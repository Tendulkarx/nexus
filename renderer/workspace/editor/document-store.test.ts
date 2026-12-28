import { history, undo } from "@codemirror/commands";
import { EditorState, type Transaction } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EditConflict, EditQuickOpenResult, EditQuickSaveRequest, EditQuickSaveResult } from "@shared/ipc-contract";
import { DocumentStore } from "./document-store";

const quickOpen = vi.fn<(req: { sessionId: string; path: string }) => Promise<EditQuickOpenResult>>();
const quickSave = vi.fn<(req: EditQuickSaveRequest) => Promise<EditQuickSaveResult>>();
const saved = (version: string): EditQuickSaveResult => ({ status: "saved", version });
const conflicted = (conflict: EditConflict): EditQuickSaveResult => ({ status: "conflict", conflict });
const loaded = (text: string, version = "v1"): EditQuickOpenResult => ({ status: "ok", text, version });

let store: DocumentStore;
beforeEach(() => {
  vi.resetAllMocks();
  quickOpen.mockResolvedValue(loaded("one\ntwo"));
  store = new DocumentStore({ quickOpen, quickSave });
});

/** Opens a file and builds its editor state, as the editor view does. */
async function openDoc(path: string, sessionId = "s1"): Promise<number> {
  await store.open(sessionId, path);
  const id = store.forSession(sessionId).activeId!;
  store.attach(id, EditorState.create({ doc: store.buffer(id)!.text }));
  return id;
}

function replaceAll(id: number, text: string) {
  const { state } = store.buffer(id)!;
  store.update(id, state!.update({ changes: { from: 0, to: state!.doc.length, insert: text } }).state);
}

const textOf = (id: number) => store.buffer(id)!.state!.doc.toString();

describe("dirty state", () => {
  it("is per document, and clears when the text is back to what was saved", async () => {
    const a = await openDoc("/a");
    const b = await openDoc("/b");
    replaceAll(a, "changed");
    expect([store.get(a)!.dirty, store.get(b)!.dirty]).toEqual([true, false]);
    expect(store.dirtyCount()).toBe(1);
    replaceAll(a, "one\ntwo");
    expect(store.get(a)!.dirty).toBe(false);
  });

  it("stays dirty when typing continues during a save", async () => {
    const id = await openDoc("/a");
    replaceAll(id, "first");
    let finish!: (r: EditQuickSaveResult) => void;
    quickSave.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const saving = store.save(id);
    replaceAll(id, "second");
    finish(saved("v2"));
    expect(await saving).toBe("saved");
    expect(store.get(id)!.dirty).toBe(true);

    quickSave.mockResolvedValueOnce(saved("v3"));
    await store.save(id);
    expect(quickSave).toHaveBeenLastCalledWith(expect.objectContaining({ content: "second", expectedVersion: "v2" }));
    expect(store.get(id)!.dirty).toBe(false);
  });

  it("keeps a CRLF file's line endings", async () => {
    quickOpen.mockResolvedValueOnce(loaded("a\r\nb\r\n"));
    const id = await openDoc("/dos.ini");
    replaceAll(id, "a\nc\n");
    quickSave.mockResolvedValueOnce(saved("v2"));
    await store.save(id);
    expect(quickSave.mock.calls[0]![0].content).toBe("a\r\nc\r\n");
  });
});

describe("conflicts", () => {
  it("keeps the buffer, and overwrites only the version the user was shown", async () => {
    const id = await openDoc("/a");
    replaceAll(id, "mine");
    const conflict: EditConflict = { reason: "changed", currentVersion: "theirs" };
    quickSave.mockResolvedValueOnce(conflicted(conflict));
    expect(await store.save(id)).toBe("conflict");
    expect(store.get(id)).toMatchObject({ dirty: true, conflict });
    expect(textOf(id)).toBe("mine");

    // An ordinary save is not an answer to the question.
    quickSave.mockResolvedValueOnce(conflicted(conflict));
    await store.save(id);
    expect(quickSave.mock.calls[1]![0]).toMatchObject({ expectedVersion: "v1", overwriteUnverified: false });

    quickSave.mockResolvedValueOnce(saved("v2"));
    expect(await store.save(id, { overwrite: true })).toBe("saved");
    expect(quickSave.mock.calls[2]![0]).toMatchObject({ expectedVersion: "theirs", overwriteUnverified: false });
    expect(store.get(id)).toMatchObject({ dirty: false, conflict: null });
  });

  it("only sends the unverified override after the user chose it", async () => {
    const id = await openDoc("/a");
    replaceAll(id, "mine");
    quickSave.mockResolvedValueOnce(conflicted({ reason: "unverified", currentVersion: null }));
    await store.save(id, { overwrite: true }); // nothing was on show yet, so nothing was agreed to
    expect(quickSave.mock.calls[0]![0].overwriteUnverified).toBe(false);
    quickSave.mockResolvedValueOnce(saved("v2"));
    await store.save(id, { overwrite: true });
    expect(quickSave.mock.calls[1]![0]).toMatchObject({ expectedVersion: "v1", overwriteUnverified: true });
  });

  it("reload takes the server's copy, but not over a failure or newer typing", async () => {
    const id = await openDoc("/a");
    replaceAll(id, "mine");
    quickOpen.mockRejectedValueOnce(new Error("offline"));
    expect(await store.reload(id)).toBe(false);
    expect(textOf(id)).toBe("mine");
    expect(store.get(id)!.error).toBe("offline");

    let finish!: (r: EditQuickOpenResult) => void;
    quickOpen.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const reloading = store.reload(id);
    replaceAll(id, "mine, more");
    finish(loaded("theirs", "v9"));
    expect(await reloading).toBe(false);
    expect(textOf(id)).toBe("mine, more");
    expect(store.get(id)!.dirty).toBe(true);

    quickOpen.mockResolvedValueOnce(loaded("theirs", "v9"));
    expect(await store.reload(id)).toBe(true);
    expect(store.buffer(id)).toMatchObject({ text: "theirs", version: "v9" });
    expect(store.get(id)!.dirty).toBe(false);
  });
});

describe("failure recovery", () => {
  it("keeps the buffer through a failed save and a reconnect, still checked against its original version", async () => {
    const id = await openDoc("/a");
    replaceAll(id, "mine");
    quickSave.mockRejectedValueOnce(
      new Error("Error invoking remote method 'edit:quickSave': Error: No active session: s1"),
    );
    expect(await store.save(id)).toBe("failed");
    expect(store.get(id)).toMatchObject({ dirty: true, busy: null, error: "No active session: s1" });

    store.moveSession("s1", "s2");
    expect(store.forSession("s1").documents).toEqual([]);
    expect(store.forSession("s2").activeId).toBe(id);
    expect(store.get(id)).toMatchObject({ dirty: true, error: null });
    expect(textOf(id)).toBe("mine");

    quickSave.mockResolvedValueOnce(saved("v2"));
    expect(await store.save(id)).toBe("saved");
    expect(quickSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "s2", expectedVersion: "v1", content: "mine" }),
    );
  });

  it("lets a file that failed to open be opened again", async () => {
    quickOpen.mockRejectedValueOnce(new Error("timeout"));
    await store.open("s1", "/a");
    expect(store.forSession("s1").documents[0]!.phase).toEqual({ kind: "failed", message: "timeout" });
    await store.open("s1", "/a");
    expect(store.forSession("s1").documents).toHaveLength(1);
    expect(store.forSession("s1").documents[0]!.phase).toEqual({ kind: "ready" });
  });
});

describe("opening and closing", () => {
  it("opens a search match in the document that's already open, keeping its unsaved text", async () => {
    const id = await openDoc("/etc/a");
    replaceAll(id, "mine");
    await openDoc("/etc/b");
    await store.open("s1", "//etc/a", { line: 7, snippet: "two" });
    expect(quickOpen).toHaveBeenCalledTimes(2);
    expect(store.forSession("s1")).toMatchObject({ activeId: id, openRequests: 3 });
    expect(store.get(id)).toMatchObject({ dirty: true, reveal: { line: 7, snippet: "two" } });
    store.clearReveal(id);
    expect(store.get(id)!.reveal).toBeNull();
  });

  it("keeps the line to show while the file loads", async () => {
    await store.open("s1", "/a", { line: 2 });
    expect(store.forSession("s1").documents[0]).toMatchObject({ phase: { kind: "ready" }, reveal: { line: 2 } });
  });

  it("activates a neighbour on close and only drops the session it's told to", async () => {
    const a = await openDoc("/a");
    const b = await openDoc("/b");
    const other = await openDoc("/a", "s2");
    replaceAll(other, "x");
    store.activate(a);
    store.close(a);
    expect(store.forSession("s1").activeId).toBe(b);
    store.discardSession("s1");
    expect(store.dirtyIn(["s1", "s2"]).map((d) => d.id)).toEqual([other]);
  });
});

describe("while Nexus quits", () => {
  it("turns away every change, undo included, but not moving around, until the quit is called off", async () => {
    const id = await openDoc("/a");
    // Stands in for the editor view, which hands its transactions to accepts() before applying them.
    let state = EditorState.create({ doc: "one", extensions: history() });
    store.attach(id, state);
    const dispatch = (tr: Transaction) => {
      if (!store.accepts([tr])) return;
      state = tr.state;
      store.update(id, state);
    };
    const type = (insert: string) => dispatch(state.update({ changes: { from: state.doc.length, insert } }));
    type("!");
    store.setHeld(true);
    type("?");
    undo({ state, dispatch });
    dispatch(state.update({ selection: { anchor: 1 } }));
    expect(textOf(id)).toBe("one!");
    expect(state.selection.main.anchor).toBe(1);

    store.setHeld(false);
    type("?");
    expect(textOf(id)).toBe("one!?");
  });
});
