/**
 * The terminal's right-click menu, shown natively through nexusAPI.Menu.popup.
 * That bridge passes only labels, separators and command ids (no disabled or
 * checked state), so unavailable items are left out and toggles say what
 * they'll do. Pure, so it is unit tested (terminal-context-menu.test.ts).
 */
export type TerminalMenuCommand =
  | "copy"
  | "paste"
  | "selectAll"
  | "clearScrollback"
  | "find"
  | "splitRight"
  | "splitDown"
  | "toggleBroadcast"
  | "toggleRecording"
  | "snippets"
  | "reset"
  | "close";

export interface TerminalMenuState {
  hasSelection: boolean;
  /** A shell is running (not opening, failed or exited). */
  isLive: boolean;
  canSplitRight: boolean;
  canSplitDown: boolean;
  broadcasting: boolean;
  recording: boolean;
  /** Label for the close item ("Close Pane", "Close Tab"), or null when this terminal can't close on its own. */
  closeLabel: string | null;
}

export type PopupItem = { label: string; commandId: number } | { type: "separator" };

export interface TerminalMenu {
  items: PopupItem[];
  /** commandId → command: commandId n is commands[n - 1]. */
  commands: TerminalMenuCommand[];
}

export function buildTerminalMenu(state: TerminalMenuState): TerminalMenu {
  const groups: [TerminalMenuCommand, string][][] = [
    [
      ...(state.hasSelection ? ([["copy", "Copy"]] as [TerminalMenuCommand, string][]) : []),
      ["paste", "Paste"],
      ["selectAll", "Select All"],
    ],
    [
      ["clearScrollback", "Clear Scrollback"],
      ["find", "Find…"],
    ],
    [
      ...(state.canSplitRight ? ([["splitRight", "Split Right"]] as [TerminalMenuCommand, string][]) : []),
      ...(state.canSplitDown ? ([["splitDown", "Split Down"]] as [TerminalMenuCommand, string][]) : []),
    ],
    state.isLive
      ? [
          ["toggleBroadcast", state.broadcasting ? "Stop Broadcasting Input" : "Broadcast Input"],
          ["toggleRecording", state.recording ? "Stop Recording Macro" : "Record Macro"],
          ["snippets", "Run Snippet or Macro…"],
        ]
      : [],
    [
      ...(state.isLive ? ([["reset", "Reset Terminal…"]] as [TerminalMenuCommand, string][]) : []),
      ...(state.closeLabel ? ([["close", state.closeLabel]] as [TerminalMenuCommand, string][]) : []),
    ],
  ];

  const items: PopupItem[] = [];
  const commands: TerminalMenuCommand[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    if (items.length > 0) items.push({ type: "separator" });
    for (const [command, label] of group) {
      commands.push(command);
      items.push({ label, commandId: commands.length });
    }
  }
  return { items, commands };
}

/** The command a popup result picked, or null when dismissed. */
export function commandFor(menu: TerminalMenu, commandId: number | null): TerminalMenuCommand | null {
  if (commandId === null) return null;
  return menu.commands[commandId - 1] ?? null;
}
