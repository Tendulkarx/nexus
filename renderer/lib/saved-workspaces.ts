import type {
  ConnectionProfileDTO,
  SavedPanelLayout,
  SavedTerminalTab,
  SavedWorkspaceEntry,
  SessionInfo,
} from "@shared/ipc-contract";
import { getOpenSessions } from "./open-sessions-store";
import { getSession } from "./sessions";
import { parseToolTab } from "@renderer/tools/tool-tabs";

const panels = new Map<string, SavedPanelLayout>();
const terminalTabs = new Map<string, { tabs: SavedTerminalTab[]; activeId: string | null }>();

/** Assign each live tab at most once; local shells have no saved identity to match. */
export function matchWorkspaceSessions(
  entries: readonly SavedWorkspaceEntry[],
  sessions: readonly SessionInfo[],
  isLive: (sessionId: string) => boolean,
): Map<string, string> {
  const used = new Set<string>();
  const matches = new Map<string, string>();
  for (const entry of entries) {
    if (entry.local || !entry.profileId) continue;
    const session = sessions.find(
      (item) => item.profileId === entry.profileId && !used.has(item.sessionId) && isLive(item.sessionId),
    );
    if (session) {
      used.add(session.sessionId);
      matches.set(entry.id, session.sessionId);
    }
  }
  return matches;
}

/** A profile may have been edited since the live session was opened. */
export function workspaceSessionMatchesProfile(session: SessionInfo, profile: ConnectionProfileDTO): boolean {
  const jumpHost = profile.jumpHost ? `${profile.jumpHost.host}:${profile.jumpHost.port || 22}` : null;
  return (
    session.profileId === profile.id &&
    session.protocol === profile.protocol &&
    (session.protocol === "serial"
      ? session.host === profile.host
      : session.host.toLowerCase() === profile.host.toLowerCase()) &&
    session.username === profile.username &&
    session.port === profile.port &&
    session.jumpHost === jumpHost &&
    (!profile.jumpHost || session.jumpHostUsername === profile.jumpHost.username)
  );
}

/** Restored panes need fresh IDs: pane registrations are shared by all sessions in a window. */
export function freshTerminalTabs(
  tabs: SavedTerminalTab[],
  activeId: string | null,
  newId: () => string = () => crypto.randomUUID(),
): { tabs: SavedTerminalTab[]; activeId: string | null } {
  let active: string | null = null;
  const restored = tabs.map((tab) => {
    const id = newId();
    if (tab.id === activeId) active = id;
    const panes = new Map(tab.layout.panes.map((pane) => [pane, newId()]));
    return {
      ...tab,
      id,
      layout: {
        ...tab.layout,
        panes: tab.layout.panes.map((pane) => panes.get(pane)!),
        active: panes.get(tab.layout.active) ?? panes.get(tab.layout.panes[0])!,
      },
    };
  });
  return { tabs: restored, activeId: active };
}

export function setSavedPanelLayout(sessionId: string, layout: SavedPanelLayout): void {
  panels.set(sessionId, layout);
}

export function getSavedPanelLayout(sessionId: string): SavedPanelLayout | null {
  return panels.get(sessionId) ?? null;
}

export function setSavedTerminalTabs(sessionId: string, tabs: SavedTerminalTab[], activeId: string | null): void {
  terminalTabs.set(sessionId, { tabs, activeId });
}

export function getSavedTerminalTabs(sessionId: string): { tabs: SavedTerminalTab[]; activeId: string | null } | null {
  return terminalTabs.get(sessionId) ?? null;
}

export function clearSavedSessionLayout(sessionId: string): void {
  panels.delete(sessionId);
  terminalTabs.delete(sessionId);
}

export function makeWorkspaceEntries(): SavedWorkspaceEntry[] {
  const { order } = getOpenSessions();
  return order.flatMap((sessionId) => {
    if (parseToolTab(sessionId)) return [];
    const session = getSession(sessionId);
    if (!session) return [];
    const terminal = terminalTabs.get(sessionId);
    return [
      {
        id: sessionId,
        name: session.name,
        profileId: session.profileId ?? null,
        local: session.protocol === "local",
        panel: panels.get(sessionId) ?? null,
        terminalTabs: terminal?.tabs ?? null,
        activeTerminalTabId: terminal?.activeId ?? null,
      },
    ];
  });
}

export function savedWorkspaceEntryForSession(session: SessionInfo): SavedWorkspaceEntry {
  const terminal = terminalTabs.get(session.sessionId);
  return {
    id: session.sessionId,
    name: session.name,
    profileId: session.profileId ?? null,
    local: session.protocol === "local",
    panel: panels.get(session.sessionId) ?? null,
    terminalTabs: terminal?.tabs ?? null,
    activeTerminalTabId: terminal?.activeId ?? null,
  };
}
