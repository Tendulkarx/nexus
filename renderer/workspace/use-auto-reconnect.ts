/**
 * Automatic reconnect for a session that dropped on its own: waits 1, 2, 5,
 * 10 and 30 s between attempts (lib/reconnect-policy.ts), stops after five,
 * and can be cancelled from the disconnected banner. Only for sessions that
 * can reopen without asking anything (a saved profile with a saved password,
 * key or agent sign-in), and never after Session › Disconnect.
 *
 * A successful attempt swaps the tab's session id (reconnect in place), so
 * WorkspaceView re-renders with the new id and this hook resets.
 */
import * as React from "react";
import { errorMessage } from "@shared/error-message";
import {
  canReconnectUnattended,
  NEEDS_PASSWORD,
  reconnectSession,
  ServerChangedError,
  wasDisconnectedByUser,
} from "@renderer/lib/session-actions";
import { reconnectDelayMs, RECONNECT_DELAYS_S } from "@renderer/lib/reconnect-policy";

export type AutoReconnectState =
  | { phase: "idle" }
  /** Counting down to attempt `attempt` (1-based). */
  | { phase: "waiting"; attempt: number; secondsLeft: number }
  | { phase: "connecting"; attempt: number }
  /** Every attempt failed; `error` is the last reason. */
  | { phase: "gave-up"; error: string }
  | { phase: "cancelled" };

const IDLE: AutoReconnectState = { phase: "idle" };

export const MAX_AUTO_RECONNECT_ATTEMPTS = RECONNECT_DELAYS_S.length;

export function useAutoReconnect(
  sessionId: string,
  disconnected: boolean,
): { state: AutoReconnectState; cancel: () => void } {
  const [state, setState] = React.useState<AutoReconnectState>(IDLE);
  /** The session whose automatic reconnect the user cancelled. */
  const [cancelledFor, setCancelledFor] = React.useState<string | null>(null);
  const active = disconnected && cancelledFor !== sessionId && !wasDisconnectedByUser(sessionId);

  React.useEffect(() => {
    if (!active) {
      setState(cancelledFor === sessionId && disconnected ? { phase: "cancelled" } : IDLE);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });

    void (async () => {
      if (!(await canReconnectUnattended(sessionId)) || stopped) {
        if (!stopped) setState(IDLE);
        return;
      }
      let lastError = "";
      for (let attempt = 0; ; attempt++) {
        const delay = reconnectDelayMs(attempt);
        if (delay === null) {
          setState({ phase: "gave-up", error: lastError });
          return;
        }
        for (let left = Math.ceil(delay / 1000); left > 0; left--) {
          setState({ phase: "waiting", attempt: attempt + 1, secondsLeft: left });
          await sleep(1000);
          if (stopped) return;
        }
        setState({ phase: "connecting", attempt: attempt + 1 });
        try {
          const newId = await reconnectSession(sessionId, { interactive: false });
          // Success unmounts this effect (the session id changes); null means it can't be done.
          if (!newId && !stopped) setState(IDLE);
          return;
        } catch (err) {
          if (stopped) return;
          lastError = errorMessage(err);
          if (err instanceof ServerChangedError) {
            setState({ phase: "gave-up", error: lastError }); // trying again can't help
            return;
          }
          if (lastError === NEEDS_PASSWORD) {
            setState(IDLE);
            return;
          }
        }
      }
    })();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [active, sessionId, cancelledFor, disconnected]);

  const cancel = React.useCallback(() => setCancelledFor(sessionId), [sessionId]);
  return { state, cancel };
}
