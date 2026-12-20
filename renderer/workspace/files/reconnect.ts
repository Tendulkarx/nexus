/**
 * "Reconnect" from a file pane whose session dropped: the same in-place reconnect as the workspace
 * header's banner and Session › Reconnect (lib/session-actions.ts), so the tab keeps its position,
 * terminal tabs and splits. Sessions without a profile can't be reopened this way.
 */
import { reconnectSession as reconnectInPlace } from "@renderer/lib/session-actions";
import { getSession } from "@renderer/lib/sessions";

export function canReconnect(sessionId: string): boolean {
  return !!getSession(sessionId)?.profileId;
}

export function reconnectSession(sessionId: string): void {
  if (!canReconnect(sessionId)) return;
  void reconnectInPlace(sessionId);
}
