/**
 * Rules for reconnecting and duplicating sessions (lib/session-actions.ts):
 * which sessions can reopen, which need a password typed first, and the
 * automatic-reconnect backoff. Pure, so it is unit tested
 * (reconnect-policy.test.ts).
 */
import type { ConnectionProfileDTO, Protocol, SessionInfo } from "@shared/ipc-contract";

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

/** True when connecting this profile means asking for a password first (none saved, password sign-in). */
export function needsPasswordPrompt(
  profile: Pick<ConnectionProfileDTO, "hasSecret" | "authType" | "protocol">,
): boolean {
  return !profile.hasSecret && profile.authType === "password" && !NO_PASSWORD_PROMPT.includes(profile.protocol);
}
