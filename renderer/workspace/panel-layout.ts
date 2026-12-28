/**
 * Which panels of a session's tab are on screen. This Mac's files, the server's files and the editor are columns
 * side by side; the terminal is a panel under them that collapses to its tab bar. Pure, tested; WorkspaceView only
 * hides and shows, so nothing here ever unmounts a running shell.
 *
 * Columns are kept most recently wanted first, and as many as fit are shown. That is what makes narrow windows work
 * without separate rules: opening a file there puts the editor in front and pushes out the column wanted least.
 */
import type { SessionInfo } from "@shared/ipc-contract";

export type ColumnPanel = "local" | "files" | "editor";
export type SessionPanel = ColumnPanel | "terminal";

export interface PanelState {
  /** Columns the user wants, most recent first. */
  columns: readonly ColumnPanel[];
  /** "unopened": no shell has been started, and only the user asking for the terminal starts one. */
  terminal: "unopened" | "open" | "collapsed";
  /** The files have been shown once. The first time brings both sides. */
  filesSeen: boolean;
}

export interface PanelContext {
  hasFiles: boolean;
  hasTerminal: boolean;
  openDocuments: number;
  /** Room for the columns in px; 0 while not measured yet. */
  width: number;
}

export interface ShownPanels {
  /** Left to right. */
  columns: readonly ColumnPanel[];
  terminal: PanelState["terminal"];
}

const DISPLAY_ORDER: readonly ColumnPanel[] = ["local", "files", "editor"];

/** Narrowest useful width of each column, px. */
export const COLUMN_MIN_WIDTH: Record<ColumnPanel, number> = { local: 210, files: 210, editor: 330 };
export const COLUMN_GAP = 4;

/** SSH opens on `sshOpensOn`; anything else with files opens on them, without starting a shell nobody asked for. */
export function initialPanels(
  session: Pick<SessionInfo, "kind" | "protocol" | "supportsTerminal">,
  sshOpensOn: "terminal" | "files",
): PanelState {
  const onTerminal =
    session.kind === "terminal" ||
    (session.supportsTerminal && session.protocol === "ssh" && sshOpensOn === "terminal");
  return onTerminal
    ? { columns: [], terminal: "open", filesSeen: false }
    : { columns: ["files", "local"], terminal: "unopened", filesSeen: true };
}

/** What the session can show right now. The editor stays available while files are open, even without file access. */
export function availablePanels(ctx: PanelContext): SessionPanel[] {
  const panels: SessionPanel[] = [];
  if (ctx.hasFiles) panels.push("files", "local");
  if (ctx.openDocuments > 0) panels.push("editor");
  if (ctx.hasTerminal) panels.push("terminal");
  return panels;
}

export function shownPanels(state: PanelState, ctx: PanelContext): ShownPanels {
  const available = availablePanels(ctx);
  const wanted = state.columns.filter((c) => available.includes(c));
  const fitting: ColumnPanel[] = [];
  let used = 0;
  for (const column of wanted) {
    const needed = COLUMN_MIN_WIDTH[column] + (fitting.length > 0 ? COLUMN_GAP : 0);
    if (fitting.length > 0 && ctx.width > 0 && used + needed > ctx.width) break;
    fitting.push(column);
    used += needed;
  }
  const columns = DISPLAY_ORDER.filter((c) => fitting.includes(c));
  const terminal = ctx.hasTerminal ? state.terminal : "unopened";
  if (columns.length > 0) return { columns, terminal };
  // Nothing else to show: the terminal if there is one running, else the files.
  if (terminal !== "unopened" || !ctx.hasFiles) return { columns, terminal: ctx.hasTerminal ? "open" : terminal };
  return { columns: ["files"], terminal };
}

export function isShown(shown: ShownPanels, panel: SessionPanel): boolean {
  return panel === "terminal" ? shown.terminal === "open" : shown.columns.includes(panel);
}

/** False for the only panel on screen: turning it off would leave an empty tab. */
export function canHide(shown: ShownPanels, panel: SessionPanel): boolean {
  return isShown(shown, panel) && shown.columns.length + (shown.terminal === "open" ? 1 : 0) > 1;
}

export function bringForward(state: PanelState, panel: SessionPanel): PanelState {
  if (panel === "terminal") return state.terminal === "open" ? state : { ...state, terminal: "open" };
  const columns = [panel, ...state.columns.filter((c) => c !== panel)];
  if (panel === "editor") return { ...state, columns };
  if (!state.filesSeen) {
    for (const side of ["files", "local"] as const) if (!columns.includes(side)) columns.push(side);
  }
  return { ...state, columns, filesSeen: true };
}

export function togglePanel(state: PanelState, ctx: PanelContext, panel: SessionPanel): PanelState {
  const shown = shownPanels(state, ctx);
  if (!isShown(shown, panel)) return bringForward(state, panel);
  if (!canHide(shown, panel)) return state;
  if (panel === "terminal") return { ...state, terminal: "collapsed" };
  return { ...state, columns: state.columns.filter((c) => c !== panel) };
}
