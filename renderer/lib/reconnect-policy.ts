/**
 * Rules for reconnecting and duplicating sessions (lib/session-actions.ts):
 * which sessions can reopen, which need a password typed first, what happens to
 * open editor documents, and the automatic-reconnect backoff. Pure, so it is unit tested
 * (reconnect-policy.test.ts).
 */
import type { ConnectionProfileDTO, Protocol, SessionInfo } from "@shared/ipc-contract";
import { originOf, sameServer } from "@shared/transfer-origin";

/** Protocols that never prompt for a password before connecting (VNC asks in its own viewer; telnet/serial log in in-band). */
const NO_PASSWORD_PROMPT: readonly Protocol[] = ["vnc", "telnet", "serial"];

/** Waits between automatic reconnect attempts, in seconds. After the last one it stops. */
export const RECONNECT_DELAYS_S: readonly number[] = [1, 2, 5, 10, 30];

/** Milliseconds to wait before automatic attempt `attempt` (0-based), or null once every attempt is used. */
export function reconnectDelayMs(attempt: number): number | null {
  const s = RECONNECT_DELAYS_S[attempt];
  return s === undefined ? null : s * 1000;
}

/** A local shell reopens on its own; anything else needs the saved profile it came from (not Quick Connect). */
export function canReopen(session: Pick<SessionInfo, "protocol" | "profileId">): boolean {
  return session.protocol === "local" || Boolean(session.profileId);
}

/**
 * What a reconnect does with the tab's editor documents. The profile may have been edited since `from` was opened, and
 * a document belongs to the server and account it was read from: it only moves to a session for the same one, even one
 * that has lost its file access (the editor stays reachable there, workspace/panel-layout.ts).
 * Otherwise unsaved documents stop the reconnect, and unchanged ones are closed, unless the new session has no files
 * at all: then any open document stops it.
 */
export function documentsOnReconnect(
  from: SessionInfo,
  to: SessionInfo,
  documents: { open: number; unsaved: number },
): "move" | "close" | "refuse" {
  const [before, after] = [originOf(from), originOf(to)];
  const same = before && after ? sameServer(before, after) : before === after;
  if (same) return "move";
  return documents.unsaved > 0 || (documents.open > 0 && to.kind !== "file") ? "refuse" : "close";
}

/** True when connecting this profile means asking for a password first (none saved, password sign-in). */
export function needsPasswordPrompt(
  profile: Pick<ConnectionProfileDTO, "hasSecret" | "authType" | "protocol">,
): boolean {
  return !profile.hasSecret && profile.authType === "password" && !NO_PASSWORD_PROMPT.includes(profile.protocol);
}
