/** Reconnecting in place with files open in the editor, when the saved connection may have been edited meanwhile. */
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionInfo } from "@shared/ipc-contract";

const ipc = vi.hoisted(() => ({
  connections: { get: vi.fn() },
  session: { connect: vi.fn(), disconnect: vi.fn(async () => ({ ok: true })) },
  edit: { quickOpen: vi.fn(async () => ({ status: "ok", text: "one", version: "v1" })), quickSave: vi.fn() },
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("./ui", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock("./session-prompts", () => ({ confirmDiscard: vi.fn(), confirmLiveClose: vi.fn(), promptForPassword: vi.fn() }));
vi.mock("./preferences", () => ({ getPreferences: vi.fn(), updatePreferences: vi.fn() }));
vi.mock("./use-transfers", () => ({ moveTransfers: vi.fn() }));

import { editorDocuments } from "./editor-documents";
import { reconnectSession, ServerChangedError } from "./session-actions";
import { getSession, setSession } from "./sessions";

const info = (sessionId: string, change: Partial<SessionInfo> = {}): SessionInfo => ({
  sessionId,
  profileId: "p",
  name: "web",
  protocol: "sftp",
  host: "web-1",
  port: 22,
  username: "deploy",
  jumpHost: null,
  homeDir: "/",
  supportsTerminal: true,
  kind: "file",
  ...change,
});

let n = 0;
/** A session with /a open in the editor. */
async function openFile(dirty: boolean): Promise<{ from: string; to: string; doc: number }> {
  const [from, to] = [`old-${++n}`, `new-${n}`];
  setSession(info(from));
  await editorDocuments.open(from, "/a");
  const doc = editorDocuments.forSession(from).activeId!;
  const state = EditorState.create({ doc: "one" });
  editorDocuments.attach(doc, state);
  if (dirty) editorDocuments.update(doc, state.update({ changes: { from: 0, insert: "mine " } }).state);
  return { from, to, doc };
}

beforeEach(() => {
  vi.clearAllMocks();
  ipc.connections.get.mockResolvedValue({ id: "p", hasSecret: true, authType: "password", protocol: "sftp" });
});

describe("reconnecting with files open in the editor", () => {
  it("carries unsaved files over to the same server", async () => {
    const { from, to, doc } = await openFile(true);
    ipc.session.connect.mockResolvedValue(info(to, { host: "WEB-1", protocol: "ssh", name: "renamed" }));
    expect(await reconnectSession(from, { interactive: false })).toBe(to);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: to, dirty: true });
  });

  it.each<[string, Partial<SessionInfo>]>([
    ["host", { host: "web-2" }],
    ["port", { port: 2222 }],
    ["user", { username: "root" }],
    ["jump host", { jumpHost: "bastion:22" }],
    ["protocol", { protocol: "ftp" }],
    ["protocol, to one without files", { protocol: "mosh", kind: "terminal" }],
  ])("keeps unsaved files on their own session when the %s changed", async (_what, change) => {
    const { from, to, doc } = await openFile(true);
    ipc.session.connect.mockResolvedValue(info(to, change));
    await expect(reconnectSession(from, { interactive: false })).rejects.toBeInstanceOf(ServerChangedError);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: from, dirty: true });
    expect(editorDocuments.buffer(doc)!.state!.doc.toString()).toBe("mine one");
    expect(getSession(from)).toBeDefined();
    expect(getSession(to)).toBeUndefined();
    expect(ipc.session.disconnect.mock.calls).toEqual([[{ sessionId: to }]]);
  });

  it.each([true, false])("keeps files open when the server stops offering SFTP (unsaved: %s)", async (dirty) => {
    const { from, to, doc } = await openFile(dirty);
    ipc.session.connect.mockResolvedValue(info(to, { protocol: "ssh", kind: "terminal" }));
    expect(await reconnectSession(from, { interactive: false })).toBe(to);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: to, dirty });
    // Access comes back: they can be saved again.
    ipc.session.connect.mockResolvedValue(info(`${to}-again`, { protocol: "ssh" }));
    expect(await reconnectSession(to, { interactive: false })).toBe(`${to}-again`);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: `${to}-again`, dirty });
  });

  it("won't swap in a session without files while even unchanged files are open", async () => {
    const { from, to, doc } = await openFile(false);
    ipc.session.connect.mockResolvedValue(info(to, { protocol: "mosh", kind: "terminal" }));
    await expect(reconnectSession(from, { interactive: false })).rejects.toThrow(/no longer gives access to files/);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: from });
    editorDocuments.close(doc);
    expect(await reconnectSession(from, { interactive: false })).toBe(to);
  });

  it("notices a file edited while the new connection was opening", async () => {
    const { from, to, doc } = await openFile(false);
    ipc.session.connect.mockImplementation(async () => {
      const { state } = editorDocuments.buffer(doc)!;
      editorDocuments.update(doc, state!.update({ changes: { from: 0, insert: "x" } }).state);
      return info(to, { host: "web-2" });
    });
    await expect(reconnectSession(from, { interactive: false })).rejects.toBeInstanceOf(ServerChangedError);
    expect(editorDocuments.get(doc)).toMatchObject({ sessionId: from, dirty: true });
  });

  it("closes unchanged files instead of pointing them at another server", async () => {
    const { from, to, doc } = await openFile(false);
    ipc.session.connect.mockResolvedValue(info(to, { host: "web-2" }));
    expect(await reconnectSession(from, { interactive: false })).toBe(to);
    expect(editorDocuments.get(doc)).toBeUndefined();
    expect(editorDocuments.forSession(to).documents).toEqual([]);
  });
});
