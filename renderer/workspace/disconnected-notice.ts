/**
 * What the disconnected banner says, sentence by sentence. Short windows show only the essential ones on screen and
 * leave the rest to the tooltip and screen readers, so the banner doesn't push the panels out of the way. Pure, tested.
 */
import { MAX_AUTO_RECONNECT_ATTEMPTS, type AutoReconnectState } from "./use-auto-reconnect";

export interface NoticePart {
  text: string;
  /** Advice that a short window leaves off the screen. Never the reason, unsaved work or a failed reconnect. */
  extra?: boolean;
  quiet?: boolean;
}

function autoReconnectText(state: AutoReconnectState): string | null {
  switch (state.phase) {
    case "waiting":
      return `Reconnecting in ${state.secondsLeft} s (attempt ${state.attempt} of ${MAX_AUTO_RECONNECT_ATTEMPTS})…`;
    case "connecting":
      return `Reconnecting (attempt ${state.attempt} of ${MAX_AUTO_RECONNECT_ATTEMPTS})…`;
    case "gave-up":
      return state.error ? `Couldn't reconnect: ${state.error}` : "Couldn't reconnect.";
    default:
      return null;
  }
}

export function disconnectedNotice(
  reason: string | null,
  unsaved: boolean,
  autoReconnect: AutoReconnectState,
): NoticePart[] {
  const auto = autoReconnectText(autoReconnect);
  return [
    { text: reason ? `Disconnected: ${reason.replace(/\.$/, "")}.` : "Disconnected." },
    { text: "The terminal and file views below are no longer live.", extra: true },
    ...(unsaved
      ? [{ text: "Unsaved changes in the editor are kept." }, { text: "Save them once you reconnect.", extra: true }]
      : []),
    ...(auto ? [{ text: auto, quiet: true }] : []),
  ];
}
