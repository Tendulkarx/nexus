import { DataStore } from "./data-store.js";
import { randomUUID } from "node:crypto";
import type {
  SavedWorkspace,
  SavedWorkspaceEntry,
  SavedWorkspaceSaveRequest,
} from "../../renderer/shared/ipc-contract.js";

interface SavedWorkspaceFile {
  version: number;
  workspaces: SavedWorkspace[];
}

const DEFAULT_FILE: SavedWorkspaceFile = { version: 1, workspaces: [] };
const MAX_WORKSPACES = 100;
const MAX_ENTRIES = 100;

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function cleanEntry(value: unknown): SavedWorkspaceEntry | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id.trim() || typeof v.name !== "string") return null;
  const profileId = typeof v.profileId === "string" ? v.profileId : null;
  const local = v.local === true;
  if (!profileId && !local) return null;

  let panel: SavedWorkspaceEntry["panel"] = null;
  if (v.panel && typeof v.panel === "object") {
    const p = v.panel as Record<string, unknown>;
    if (
      Array.isArray(p.columns) &&
      p.columns.length <= 3 &&
      p.columns.every((c) => c === "local" || c === "files" || c === "editor") &&
      new Set(p.columns).size === p.columns.length
    ) {
      panel = {
        columns: p.columns as SavedPanelColumn[],
        terminal: p.terminal === "open" || p.terminal === "collapsed" ? p.terminal : "unopened",
        filesSeen: p.filesSeen === true,
      };
    }
  }

  let terminalTabs: SavedWorkspaceEntry["terminalTabs"] = null;
  if (Array.isArray(v.terminalTabs)) {
    terminalTabs = v.terminalTabs
      .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === "object")
      .map((t) => {
        const l = t.layout && typeof t.layout === "object" ? (t.layout as Record<string, unknown>) : null;
        const panes =
          l && Array.isArray(l.panes)
            ? [...new Set(l.panes.filter((p): p is string => typeof p === "string" && p.length > 0))].slice(0, 4)
            : [];
        if (!panes.length) return null;
        return {
          id: typeof t.id === "string" ? t.id : randomUUID(),
          label: typeof t.label === "string" ? t.label : "Terminal",
          layout: {
            panes,
            direction: (l?.direction === "vertical" ? "vertical" : "horizontal") as "horizontal" | "vertical",
            active: typeof l?.active === "string" && panes.includes(l.active) ? l.active : panes[0],
          },
        };
      })
      .filter((t): t is NonNullable<typeof t> => t !== null)
      .slice(0, 20);
    if (terminalTabs.length === 0) terminalTabs = null;
  }

  return {
    id: v.id,
    name: v.name.trim().slice(0, 200) || "Session",
    profileId,
    local,
    panel,
    terminalTabs,
    activeTerminalTabId: typeof v.activeTerminalTabId === "string" ? v.activeTerminalTabId : null,
  };
}

type SavedPanelColumn = "local" | "files" | "editor";

function cleanWorkspace(value: unknown): SavedWorkspace | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || typeof v.name !== "string" || !Array.isArray(v.entries)) return null;
  const now = Date.now();
  const entries = v.entries
    .map(cleanEntry)
    .filter((e): e is SavedWorkspaceEntry => e !== null)
    .slice(0, MAX_ENTRIES);
  return {
    id: v.id,
    name: v.name.trim().slice(0, 200) || "Untitled workspace",
    entries,
    activeEntryId: typeof v.activeEntryId === "string" ? v.activeEntryId : null,
    createdAt: finiteTime(v.createdAt, now),
    updatedAt: finiteTime(v.updatedAt, now),
  };
}

export class SavedWorkspaceStore {
  private store = new DataStore<SavedWorkspaceFile>("saved-workspaces.json", DEFAULT_FILE);

  async list(): Promise<SavedWorkspace[]> {
    const data = await this.store.load();
    const workspaces = data.workspaces
      .map(cleanWorkspace)
      .filter((w): w is SavedWorkspace => w !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_WORKSPACES);
    return workspaces;
  }

  async save(input: SavedWorkspaceSaveRequest): Promise<SavedWorkspace> {
    const data = await this.store.load();
    const now = Date.now();
    const id = input.id && data.workspaces.some((w) => w.id === input.id) ? input.id : randomUUID();
    const existing = data.workspaces.find((w) => w.id === id);
    const entries = input.entries
      .map(cleanEntry)
      .filter((entry): entry is SavedWorkspaceEntry => entry !== null)
      .slice(0, MAX_ENTRIES);
    const workspace: SavedWorkspace = {
      id,
      name: input.name.trim().slice(0, 200) || "Untitled workspace",
      entries,
      activeEntryId:
        input.activeEntryId && entries.some((entry) => entry.id === input.activeEntryId) ? input.activeEntryId : null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    data.workspaces = [workspace, ...data.workspaces.filter((w) => w.id !== id)].slice(0, MAX_WORKSPACES);
    await this.store.save(data);
    return workspace;
  }

  async delete(id: string): Promise<boolean> {
    const data = await this.store.load();
    const next = data.workspaces.filter((workspace) => workspace.id !== id);
    if (next.length === data.workspaces.length) return false;
    data.workspaces = next;
    await this.store.save(data);
    return true;
  }
}

export const savedWorkspaceStore = new SavedWorkspaceStore();
