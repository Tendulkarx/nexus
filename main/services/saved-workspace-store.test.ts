import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let userDataDir: string;
vi.mock("electron", () => ({ app: { getPath: () => userDataDir, on: vi.fn() } }));

import { SavedWorkspaceStore } from "./saved-workspace-store.js";

beforeEach(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-workspaces-"));
});

afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

describe("SavedWorkspaceStore", () => {
  it("saves profile references and layout order without credentials", async () => {
    const store = new SavedWorkspaceStore();
    const saved = await store.save({
      name: "Development",
      activeEntryId: "session-b",
      entries: [
        {
          id: "session-a",
          name: "Web",
          profileId: "profile-a",
          local: false,
          panel: { columns: ["files", "local"], terminal: "collapsed", filesSeen: true },
          terminalTabs: null,
          activeTerminalTabId: null,
        },
        {
          id: "session-b",
          name: "Build",
          profileId: null,
          local: true,
          panel: null,
          terminalTabs: null,
          activeTerminalTabId: null,
        },
      ],
    });

    expect(saved.entries.map((entry) => entry.id)).toEqual(["session-a", "session-b"]);
    expect(saved.activeEntryId).toBe("session-b");
    expect(saved.entries[0]).not.toHaveProperty("secret");

    const reloaded = new SavedWorkspaceStore();
    expect(await reloaded.list()).toEqual([saved]);
  });

  it("sanitizes malformed panel and terminal layout data", async () => {
    const store = new SavedWorkspaceStore();
    const saved = await store.save({
      name: "Sanitized",
      activeEntryId: null,
      entries: [
        {
          id: "session-a",
          name: "Server",
          profileId: "profile-a",
          local: false,
          panel: {
            columns: ["files", "files", "editor", "local"],
            terminal: "open",
            filesSeen: true,
          },
          terminalTabs: [
            {
              id: "tab-a",
              label: "Terminal",
              layout: {
                panes: ["pane-a", "pane-a", "", "pane-b", "pane-c", "pane-d", "pane-e"],
                direction: "horizontal",
                active: "pane-e",
              },
            },
          ],
          activeTerminalTabId: "tab-a",
        },
      ],
    });

    expect(saved.entries[0].panel).toBeNull();
    expect(saved.entries[0].terminalTabs?.[0].layout.panes).toEqual(["pane-a", "pane-b", "pane-c", "pane-d"]);
  });

  it("falls back to a normal terminal when no saved tab is usable", async () => {
    const saved = await new SavedWorkspaceStore().save({
      name: "Empty tabs",
      activeEntryId: null,
      entries: [
        {
          id: "session",
          name: "Server",
          profileId: "profile",
          local: false,
          panel: null,
          terminalTabs: [],
          activeTerminalTabId: null,
        },
      ],
    });
    expect(saved.entries[0].terminalTabs).toBeNull();
  });

  it("updates by id and deletes a saved workspace", async () => {
    const store = new SavedWorkspaceStore();
    const first = await store.save({ name: "First", entries: [], activeEntryId: null });
    const updated = await store.save({ id: first.id, name: "Renamed", entries: [], activeEntryId: null });

    expect(updated.id).toBe(first.id);
    expect(updated.name).toBe("Renamed");
    expect(updated.createdAt).toBe(first.createdAt);
    expect(await store.delete(first.id)).toBe(true);
    expect(await store.delete(first.id)).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});
