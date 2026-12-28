/**
 * What tabs and the Session menu do to sessions: close (with the live-session
 * confirmation), Close Others / to the Right, reconnect in place, duplicate,
 * disconnect, pop out, and terminal text zoom. Shared by AppShell (tab strip,
 * menu actions), WorkspaceView (Reconnect banner) and SessionWindowView.
 *
 * Reconnect in place opens a new session from the same profile (or a new
 * local shell) and swaps it into the old tab with replaceOpenSession, so the
 * tab keeps its position and its terminal tabs and splits, which reopen
 * against the new session (TerminalPane re-initialises on a session id change).
 */
import type { ConnectionProfileDTO, SessionInfo } from "@shared/ipc-contract";
import { errorMessage } from "@shared/error-message";
import { originAddress } from "@shared/transfer-origin";
import { parseToolTab } from "@renderer/tools/tool-tabs";
import { zoomedFontSize } from "@renderer/workspace/terminal/terminal-zoom";
import { ipc } from "./ipc";
import { getSession, removeSession, setSession } from "./sessions";
import { clearSessionStatus, isSessionLive, setSessionStatus } from "./session-status";
import { closeOpenSessions, getOpenSessions, insertOpenSessionAfter, replaceOpenSession } from "./open-sessions-store";
import {
  closeSessionPrompt,
  closeTabsPrompt,
  discardDocumentsPrompt,
  disconnectSessionPrompt,
  reconnectSessionPrompt,
  sessionLabel,
} from "./close-confirmation";
import { editorDocuments } from "./editor-documents";
import { confirmDiscard, confirmLiveClose, promptForPassword } from "./session-prompts";
import { canReopen, documentsOnReconnect, needsPasswordPrompt } from "./reconnect-policy";
import { otherTabs, tabsToTheRight } from "./tab-navigation";
import { describeConnectFailure } from "./connect-error";
import { getPreferences, updatePreferences } from "./preferences";
import { toast } from "./ui";
import { moveTransfers } from "./use-transfers";

/** A failed reconnect or duplicate, in words fit for a toast or the disconnected banner. */
export class SessionOpenError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "SessionOpenError";
  }
}

/** The saved connection now leads somewhere else, and the tab has documents from where it led before. */
export class ServerChangedError extends SessionOpenError {}

/** Thrown by a non-interactive reconnect that would have to ask for a password. */
export const NEEDS_PASSWORD = "A password is needed to reconnect.";

const reconnecting = new Map<string, Promise<string | null>>();
/** Tabs closed while their reconnect was still connecting: the new session is closed when it arrives. */
const closedWhileReconnecting = new Set<string>();
/** Sessions the user disconnected from the Session menu: no automatic reconnect for those. */
const disconnectedByUser = new Set<string>();

function toastFailure(err: unknown, what: string) {
  if (err instanceof SessionOpenError) toast.error(err.message, { description: err.hint });
  else toast.error(`${what}: ${errorMessage(err)}`);
}

function isLiveSessionTab(id: string): boolean {
  return !parseToolTab(id) && getSession(id) !== undefined && isSessionLive(id);
}

async function disposeSession(sessionId: string): Promise<void> {
  if (reconnecting.has(sessionId)) closedWhileReconnecting.add(sessionId);
  try {
    await ipc.session.disconnect({ sessionId });
  } catch {
    // Best-effort: it may already be gone.
  }
  removeSession(sessionId);
  clearSessionStatus(sessionId);
  disconnectedByUser.delete(sessionId);
}

// ── Closing tabs ────────────────────────────────────────────────────────────

/**
 * Closes tabs (sessions disconnect, tools just close). Asks first when any is a live session and
 * Settings › Sessions › Confirm before closing live sessions is on, and always when files in the
 * editor have unsaved changes. Resolves false if cancelled.
 */
export async function closeTabs(ids: readonly string[], { confirm = true } = {}): Promise<boolean> {
  if (ids.length === 0) return true;
  const live = ids.filter(isLiveSessionTab).map((id) => getSession(id)!);
  const unsaved = editorDocuments.dirtyIn(ids);
  if (unsaved.length > 0) {
    if (!(await confirmDiscard(discardDocumentsPrompt(unsaved.map((d) => d.name))))) return false;
  } else if (confirm && live.length > 0) {
    const prompt = ids.length === 1 ? closeSessionPrompt(live[0]) : closeTabsPrompt(live, ids.length);
    if (!(await confirmLiveClose(prompt))) return false;
  }
  closeOpenSessions(ids);
  for (const id of ids) editorDocuments.discardSession(id);
  await Promise.all(ids.filter((id) => !parseToolTab(id)).map(disposeSession));
  return true;
}

export function closeOtherTabs(id: string): Promise<boolean> {
  return closeTabs(otherTabs(getOpenSessions().order, id));
}

export function closeTabsToTheRight(id: string): Promise<boolean> {
  return closeTabs(tabsToTheRight(getOpenSessions().order, id));
}

// ── Opening another session like an existing one ───────────────────────────

/** A new session like `s`: a local shell, or its profile (asking for a password when none is saved). Null if cancelled. */
async function openLike(s: SessionInfo, interactive: boolean): Promise<SessionInfo | null> {
  if (s.protocol === "local") return ipc.session.openLocal();
  if (!s.profileId) return null;
  let profile: ConnectionProfileDTO | null;
  try {
    profile = await ipc.connections.get({ id: s.profileId });
  } catch (err) {
    throw new SessionOpenError(errorMessage(err));
  }
  if (!profile) throw new SessionOpenError(`The saved connection for ${sessionLabel(s)} no longer exists.`);
  let secret: string | undefined;
  if (needsPasswordPrompt(profile)) {
    if (!interactive) throw new SessionOpenError(NEEDS_PASSWORD);
    const typed = await promptForPassword(`Password for ${sessionLabel(s)}`);
    if (typed === null) return null;
    secret = typed;
  }
  try {
    return await ipc.session.connect({ profileId: profile.id, secret });
  } catch (err) {
    const failure = describeConnectFailure(errorMessage(err), profile);
    throw new SessionOpenError(failure.title, failure.hint);
  }
}

/** Whether reconnecting can happen without asking anything (for automatic reconnects). */
export async function canReconnectUnattended(sessionId: string): Promise<boolean> {
  const s = getSession(sessionId);
  if (!s || s.protocol === "local" || !s.profileId || disconnectedByUser.has(sessionId)) return false;
  try {
    const profile = await ipc.connections.get({ id: s.profileId });
    return profile !== null && !needsPasswordPrompt(profile);
  } catch {
    return false;
  }
}

async function doReconnect(sessionId: string, confirm: boolean, interactive: boolean): Promise<string | null> {
  const old = getSession(sessionId);
  if (!old || !canReopen(old)) return null;
  if (confirm && isSessionLive(sessionId) && !(await confirmLiveClose(reconnectSessionPrompt(old)))) return null;
  const info = await openLike(old, interactive);
  if (!info) return null;
  if (closedWhileReconnecting.delete(sessionId)) {
    void ipc.session.disconnect({ sessionId: info.sessionId }).catch(() => {});
    return null;
  }
  // Decided from the session that was opened, not the profile, and with nothing awaited before the swap.
  const unsaved = editorDocuments.dirtyIn([sessionId]).length;
  const open = editorDocuments.forSession(sessionId).documents.length;
  const documents = documentsOnReconnect(old, info, { open, unsaved });
  if (documents === "refuse") {
    void ipc.session.disconnect({ sessionId: info.sessionId }).catch(() => {});
    const server = `${originAddress(old)}${old.port ? `:${old.port}` : ""}`;
    if (unsaved === 0) {
      throw new ServerChangedError(
        `This connection no longer gives access to files, and ${open === 1 ? "a file" : `${open} files`} from ${server} ${open === 1 ? "is" : "are"} still open.`,
        "Close them in the editor, or set the connection back, then reconnect.",
      );
    }
    throw new ServerChangedError(
      `This connection was changed since ${unsaved === 1 ? "a file" : `${unsaved} files`} with unsaved changes came from ${server}.`,
      "Set the connection back to that server to save them, or close them, then reconnect.",
    );
  }
  setSession(info);
  if (documents === "move") {
    editorDocuments.moveSession(sessionId, info.sessionId);
  } else {
    editorDocuments.discardSession(sessionId);
    if (open > 0) {
      toast.info(`Closed ${open === 1 ? "a file" : `${open} files`} from ${originAddress(old)}`, {
        description: "This connection now goes to a different server or account. Nothing was unsaved.",
      });
    }
  }
  moveTransfers(sessionId, info.sessionId);
  replaceOpenSession(sessionId, info.sessionId);
  disconnectedByUser.delete(sessionId);
  void ipc.session.disconnect({ sessionId }).catch(() => {});
  removeSession(sessionId);
  clearSessionStatus(sessionId);
  return info.sessionId;
}

/**
 * Reconnects in place; resolves to the new session id, or null when cancelled or not possible
 * (a Quick Connect session has no profile to reopen). Interactive reconnects ask for a password if
 * needed and show failures as a toast; unattended ones (the automatic reconnect) reject instead.
 * `confirm` asks first when the session is still live (Session › Reconnect on a working session).
 */
export function reconnectSession(
  sessionId: string,
  { confirm = false, interactive = true }: { confirm?: boolean; interactive?: boolean } = {},
): Promise<string | null> {
  const running = reconnecting.get(sessionId);
  if (running) return interactive ? running.catch(() => null) : running;
  const attempt = doReconnect(sessionId, confirm, interactive).finally(() => reconnecting.delete(sessionId));
  reconnecting.set(sessionId, attempt);
  if (!interactive) return attempt;
  return attempt.catch((err: unknown) => {
    toastFailure(err, "Couldn't reconnect");
    return null;
  });
}

/**
 * Session › Duplicate Session: another session of the same profile (or another local shell),
 * opened in the tab next to this one, or in its own window from a popped-out session window.
 */
export async function duplicateSession(sessionId: string, placement: "tab" | "window" = "tab"): Promise<void> {
  const s = getSession(sessionId);
  if (!s) return;
  if (!canReopen(s)) {
    toast.error("Only saved connections and local shells can be duplicated.");
    return;
  }
  try {
    const info = await openLike(s, true);
    if (!info) return;
    setSession(info);
    if (placement === "window") await openInNewWindow(info.sessionId);
    else insertOpenSessionAfter(sessionId, info.sessionId);
  } catch (err) {
    toastFailure(err, "Couldn't duplicate the session");
  }
}

/** Session › Disconnect: closes the connection but keeps the tab, with its Reconnect banner. */
export async function disconnectSession(sessionId: string): Promise<void> {
  const s = getSession(sessionId);
  if (!s || !isSessionLive(sessionId)) return;
  if (!(await confirmLiveClose(disconnectSessionPrompt(s)))) return;
  disconnectedByUser.add(sessionId);
  try {
    await ipc.session.disconnect({ sessionId });
  } catch {
    // Already gone: show it as disconnected all the same.
  }
  setSessionStatus(sessionId, { state: "disconnected" });
}

export function wasDisconnectedByUser(sessionId: string): boolean {
  return disconnectedByUser.has(sessionId);
}

// ── Windows ─────────────────────────────────────────────────────────────────

async function openInNewWindow(sessionId: string): Promise<void> {
  await window.nexusAPI.ipc.invoke("window:openSessionWindow", { sessionId });
}

/**
 * Moves a session tab into its own window (the new window takes the session over). Editor
 * documents stay behind in this window's memory, so unsaved ones have to be dealt with first.
 */
export async function popOutSession(sessionId: string): Promise<void> {
  const blocked = () => {
    if (editorDocuments.dirtyIn([sessionId]).length === 0) return false;
    toast.error("Save or close your edited files before moving this session to a new window.");
    return true;
  };
  if (blocked()) return;
  try {
    await openInNewWindow(sessionId);
    if (blocked()) return; // edited while the window was opening: keep this tab too
    editorDocuments.discardSession(sessionId);
    closeOpenSessions([sessionId]);
  } catch (err) {
    toast.error(`Couldn't open a new window: ${errorMessage(err)}`);
  }
}

// ── Terminal text size ──────────────────────────────────────────────────────

/** A size sent but not yet confirmed, so quick repeated presses keep counting from it. */
let pendingFontSize: number | null = null;

/**
 * View › Make Text Bigger / Smaller / Actual Size: changes Settings › Terminal › font size, so
 * every terminal follows and it's kept. Other actions, and sizes already at a limit, do nothing.
 */
export function applyTerminalZoom(action: string): void {
  const current = pendingFontSize ?? getPreferences().terminal.fontSize;
  const next = zoomedFontSize(current, action);
  if (next === null) return;
  pendingFontSize = next;
  void updatePreferences({ terminal: { fontSize: next } })
    .catch(() => {
      // Settings shows the stored value; nothing else to undo.
    })
    .finally(() => {
      if (pendingFontSize === next) pendingFontSize = null;
    });
}
