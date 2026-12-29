import { describe, expect, it } from "vitest";
import { freshTerminalTabs, matchWorkspaceSessions, workspaceSessionMatchesProfile } from "./saved-workspaces";
import type { ConnectionProfileDTO, SavedWorkspaceEntry, SessionInfo } from "@shared/ipc-contract";

const entry = (id: string, profileId: string | null, local = false): SavedWorkspaceEntry => ({
  id,
  name: id,
  profileId,
  local,
  panel: null,
  terminalTabs: null,
  activeTerminalTabId: null,
});
const session = (sessionId: string, profileId: string): SessionInfo => ({
  sessionId,
  profileId,
  name: sessionId,
  protocol: "ssh",
  host: "example.com",
  port: 22,
  username: "user",
  jumpHost: null,
  homeDir: "/",
  supportsTerminal: true,
  kind: "file",
});

describe("restoring terminal layouts", () => {
  it("allocates fresh pane and tab IDs while keeping the active tab and split", () => {
    const tabs = [
      {
        id: "original-tab",
        label: "Terminal",
        layout: { panes: ["left", "right"], direction: "horizontal" as const, active: "right" },
      },
    ];
    let sequence = 0;
    const restored = freshTerminalTabs(tabs, "original-tab", () => `new-${++sequence}`);
    expect(restored).toEqual({
      activeId: "new-1",
      tabs: [
        {
          id: "new-1",
          label: "Terminal",
          layout: { panes: ["new-2", "new-3"], direction: "horizontal", active: "new-3" },
        },
      ],
    });

    expect(tabs[0].layout.panes).toEqual(["left", "right"]);
  });
});

describe("reusing workspace sessions", () => {
  it("matches each live session at most once and excludes disconnected tabs and local shells", () => {
    const entries = [entry("one", "p"), entry("two", "p"), entry("three", "p"), entry("local", null, true)];
    const sessions = [session("dead", "p"), session("first", "p"), session("second", "p")];
    expect([...matchWorkspaceSessions(entries, sessions, (id) => id !== "dead")]).toEqual([
      ["one", "first"],
      ["two", "second"],
    ]);
  });

  it("does not reuse a session if its profile now points to a different server, account, port, or route", () => {
    const profile: ConnectionProfileDTO = {
      id: "p",
      name: "test",
      protocol: "ssh",
      host: "example.com",
      port: 22,
      username: "user",
      authType: "agent",
      tags: [],
      hasSecret: false,
    };
    const live = session("live", "p");
    expect(workspaceSessionMatchesProfile(live, profile)).toBe(true);
    for (const change of [
      { host: "other.example" },
      { username: "other" },
      { port: 2222 },
      { protocol: "sftp" as const },
      {
        jumpHost: {
          host: "jump.example",
          port: 22,
          username: "user",
          authType: "agent" as const,
          hasSecret: false,
        },
      },
    ]) {
      expect(workspaceSessionMatchesProfile(live, { ...profile, ...change })).toBe(false);
    }
    expect(workspaceSessionMatchesProfile({ ...live, port: undefined }, profile)).toBe(false);
    const jumpProfile = {
      ...profile,
      jumpHost: { host: "jump.example", port: 22, username: "user", authType: "agent" as const, hasSecret: false },
    };
    const jumped = { ...live, jumpHost: "jump.example:22", jumpHostUsername: "user" };
    expect(workspaceSessionMatchesProfile(jumped, jumpProfile)).toBe(true);
    expect(workspaceSessionMatchesProfile({ ...jumped, jumpHostUsername: "other" }, jumpProfile)).toBe(false);
  });
});
