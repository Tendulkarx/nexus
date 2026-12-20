/**
 * The session tab strip's right-click menu, shown natively through
 * nexusAPI.Menu.popup (labels, separators and command ids only, so items that
 * don't apply are left out rather than disabled). Pure, so it is unit tested
 * (session-tab-menu.test.ts).
 */
export type SessionTabCommand = "duplicate" | "reconnect" | "close" | "closeOthers" | "closeRight" | "newWindow";

export interface SessionTabMenuState {
  /** A session tab (false for a tool tab). */
  isSession: boolean;
  /** The session can be opened again: it has a saved profile, or it's a local shell. */
  canReopen: boolean;
  hasOtherTabs: boolean;
  hasTabsToTheRight: boolean;
}

export type PopupItem = { label: string; commandId: number } | { type: "separator" };

export interface SessionTabMenu {
  items: PopupItem[];
  /** commandId n is commands[n - 1]. */
  commands: SessionTabCommand[];
}

export function buildSessionTabMenu(state: SessionTabMenuState): SessionTabMenu {
  const groups: [SessionTabCommand, string][][] = [
    state.isSession && state.canReopen
      ? [
          ["duplicate", "Duplicate"],
          ["reconnect", "Reconnect"],
        ]
      : [],
    [
      ["close", "Close"],
      ...(state.hasOtherTabs ? ([["closeOthers", "Close Others"]] as [SessionTabCommand, string][]) : []),
      ...(state.hasTabsToTheRight
        ? ([["closeRight", "Close Tabs to the Right"]] as [SessionTabCommand, string][])
        : []),
    ],
    state.isSession ? [["newWindow", "Move to New Window"]] : [],
  ];
  const items: PopupItem[] = [];
  const commands: SessionTabCommand[] = [];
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

export function sessionTabCommandFor(menu: SessionTabMenu, commandId: number | null): SessionTabCommand | null {
  return commandId === null ? null : (menu.commands[commandId - 1] ?? null);
}
