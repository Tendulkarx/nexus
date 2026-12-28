import { describe, expect, it } from "vitest";

import type { SessionInfo, TransferItem, TransferOrigin } from "@shared/ipc-contract";
import { pickSession } from "@shared/transfer-origin";

import { transferSections, transferStatusText } from "./transfer-overview.js";
import { summarizeQueue } from "./transfer-store.js";

const web: TransferOrigin = {
  profileId: "p1",
  name: "web",
  protocol: "sftp",
  host: "web-1",
  port: 22,
  username: "deploy",
  jumpHost: null,
};
const nas: TransferOrigin = { ...web, profileId: "p2", name: "nas", protocol: "ftp", host: "nas", port: 21 };

function item(id: string, overrides: Partial<TransferItem> = {}): TransferItem {
  return {
    transferId: id,
    sessionId: "s1",
    direction: "download",
    name: id,
    localPath: `/l/${id}`,
    remotePath: `/r/${id}`,
    status: "queued",
    transferred: 0,
    total: 0,
    bytesPerSec: 0,
    origin: web,
    ...overrides,
  };
}

function session(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    profileId: "p1",
    name: "web",
    protocol: "ssh",
    host: "web-1",
    port: 22,
    jumpHost: null,
    username: "deploy",
    homeDir: "/",
    supportsTerminal: true,
    kind: "file",
    ...overrides,
  };
}

describe("transfers across sessions", () => {
  const items = [
    item("old", { status: "done", total: 100, transferred: 100, origin: nas, sessionId: "s2" }),
    item("a", { status: "active", total: 200, transferred: 50, bytesPerSec: 10 }),
    // The same server through another session: same section.
    item("b", { status: "active", total: 200, transferred: 150, bytesPerSec: 30, sessionId: "s3" }),
    item("c", { status: "paused", total: 1000, transferred: 900, origin: nas, sessionId: "gone" }),
  ];

  it("groups by server rather than session, busy servers first", () => {
    const sections = transferSections(items);
    expect(sections.map((s) => [s.name, s.address, s.items.map((i) => i.transferId)])).toEqual([
      ["web", "deploy@web-1", ["a", "b"]],
      ["nas", "deploy@nas", ["old", "c"]],
    ]);
    expect(sections[0]!.summary).toMatchObject({ pending: 2, transferred: 200, total: 400, bytesPerSec: 40 });
    expect(sections[1]!.summary).toMatchObject({ pending: 0, done: 1, paused: 1 });
  });

  it("adds everything up without counting interrupted bytes as progress", () => {
    expect(summarizeQueue(items)).toMatchObject({ pending: 2, done: 1, paused: 1, transferred: 300, total: 500 });
  });

  it("says in the status bar what is moving and what is waiting for the user", () => {
    expect(transferStatusText([])).toBe("");
    expect(transferStatusText(items)).toBe("2 transfers · 50% · 1 needs attention");
    expect(transferStatusText([item("x", { status: "conflict" })])).toBe("1 transfer needs attention");
    expect(transferStatusText([item("x", { status: "done" })])).toBe("");
  });
});

describe("pickSession", () => {
  it("prefers the transfer's own session, then any to the same server", () => {
    const other = session("s9");
    expect(pickSession(item("a"), [other, session("s1")])?.sessionId).toBe("s1");
    expect(pickSession(item("a"), [other])?.sessionId).toBe("s9");
  });

  it("never picks another server, account, port or route, or a session without files", () => {
    const wrong = [
      session("s2", { host: "web-2" }),
      session("s3", { username: "root" }),
      session("s4", { port: 2222 }),
      session("s5", { jumpHost: "bastion:22" }),
      session("s6", { kind: "terminal" }),
      session("s7", { protocol: "ftp" }),
    ];
    expect(pickSession(item("a"), wrong)).toBeNull();
    expect(pickSession(item("a", { origin: undefined }), [session("s8")])).toBeNull();
  });
});
