import { describe, expect, it } from "vitest";

import {
  availablePanels,
  bringForward,
  canHide,
  initialPanels,
  shownPanels,
  togglePanel,
  type PanelContext,
} from "./panel-layout.js";

const wide: PanelContext = { hasFiles: true, hasTerminal: true, openDocuments: 0, width: 1200 };
const ssh = { kind: "file", protocol: "ssh", supportsTerminal: true } as const;
const sftp = { kind: "file", protocol: "sftp", supportsTerminal: true } as const;
const shell = { kind: "terminal", protocol: "local", supportsTerminal: true } as const;

describe("a session tab's panels", () => {
  it("opens SSH on the preferred view and never starts a shell for the others", () => {
    expect(shownPanels(initialPanels(ssh, "terminal"), wide)).toEqual({ columns: [], terminal: "open" });
    expect(shownPanels(initialPanels(ssh, "files"), wide)).toEqual({
      columns: ["local", "files"],
      terminal: "unopened",
    });
    expect(initialPanels(sftp, "terminal").terminal).toBe("unopened");
    expect(initialPanels(shell, "files").terminal).toBe("open");
  });

  it("shows files beside a running terminal, both sides the first time only", () => {
    const first = togglePanel(initialPanels(ssh, "terminal"), wide, "files");
    expect(shownPanels(first, wide)).toEqual({ columns: ["local", "files"], terminal: "open" });
    const without = togglePanel(togglePanel(first, wide, "local"), wide, "files");
    expect(shownPanels(without, wide).columns).toEqual([]);
    expect(shownPanels(togglePanel(without, wide, "files"), wide).columns).toEqual(["files"]);
  });

  it("puts an opened file in front and drops what no longer fits", () => {
    const ctx = { ...wide, openDocuments: 1 };
    const state = bringForward(initialPanels(ssh, "files"), "editor");
    expect(shownPanels(state, ctx).columns).toEqual(["local", "files", "editor"]);
    expect(shownPanels(state, { ...ctx, width: 600 }).columns).toEqual(["files", "editor"]);
    expect(shownPanels(state, { ...ctx, width: 300 }).columns).toEqual(["editor"]);
    // A column that didn't fit comes forward when asked for, rather than being turned off.
    const local = togglePanel(state, { ...ctx, width: 300 }, "local");
    expect(shownPanels(local, { ...ctx, width: 300 }).columns).toEqual(["local"]);
  });

  it("won't hide the last panel, and collapsing never forgets a terminal is running", () => {
    const alone = initialPanels(ssh, "terminal");
    expect(canHide(shownPanels(alone, wide), "terminal")).toBe(false);
    expect(togglePanel(alone, wide, "terminal")).toBe(alone);
    const collapsed = togglePanel(bringForward(alone, "files"), wide, "terminal");
    expect(shownPanels(collapsed, wide).terminal).toBe("collapsed");
  });

  it("falls back to the running terminal, else the files, when the last document closes", () => {
    const ctx = { ...wide, openDocuments: 1 };
    let state = bringForward(initialPanels(ssh, "files"), "editor");
    state = togglePanel(togglePanel(state, ctx, "local"), ctx, "files");
    expect(shownPanels(state, ctx).columns).toEqual(["editor"]);
    expect(shownPanels(state, wide)).toEqual({ columns: ["files"], terminal: "unopened" });
    expect(shownPanels({ ...state, terminal: "collapsed" }, wide)).toEqual({ columns: [], terminal: "open" });
  });

  it("keeps open files reachable when a reconnect loses file access", () => {
    const ctx = { ...wide, hasFiles: false, openDocuments: 1 };
    expect(availablePanels(ctx)).toEqual(["editor", "terminal"]);
    const state = bringForward(initialPanels(ssh, "terminal"), "editor");
    expect(shownPanels(state, ctx)).toEqual({ columns: ["editor"], terminal: "open" });
  });
});
