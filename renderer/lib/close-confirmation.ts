/**
 * Wording for "are you sure?" prompts before closing live sessions, terminal
 * tabs and panes (Settings › Sessions › Confirm before closing live sessions).
 * Pure, so it is unit tested (close-confirmation.test.ts); the dialog itself
 * is lib/session-prompts.tsx.
 */
import type { SessionInfo } from "@shared/ipc-contract";

export interface ClosePrompt {
  title: string;
  description: string;
  confirmLabel: string;
}

type SessionLabelFields = Pick<SessionInfo, "name" | "username" | "host" | "protocol">;

/** How a prompt names a session: "deploy@web-1" when it has a user and host, otherwise its name. */
export function sessionLabel(s: SessionLabelFields): string {
  if (s.protocol === "local") return s.name || "Local shell";
  if (s.username && s.host) return `${s.username}@${s.host}`;
  return s.host || s.name;
}

function whatCloses(s: Pick<SessionInfo, "protocol">): string {
  return s.protocol === "local" ? "The shell will be closed." : "The connection will be closed.";
}

export function closeSessionPrompt(s: SessionLabelFields): ClosePrompt {
  return { title: `Close ${sessionLabel(s)}?`, description: whatCloses(s), confirmLabel: "Close" };
}

export function disconnectSessionPrompt(s: SessionLabelFields): ClosePrompt {
  return {
    title: `Disconnect ${sessionLabel(s)}?`,
    description: "The tab stays open so you can reconnect.",
    confirmLabel: "Disconnect",
  };
}

export function reconnectSessionPrompt(s: SessionLabelFields): ClosePrompt {
  return {
    title: `Reconnect ${sessionLabel(s)}?`,
    description: "The current connection will be closed and a new one opened in this tab.",
    confirmLabel: "Reconnect",
  };
}

/** Close Others / Close Tabs to the Right: one prompt naming the live sessions among `tabCount` tabs. */
export function closeTabsPrompt(live: readonly SessionLabelFields[], tabCount: number): ClosePrompt {
  const title = `Close ${tabCount} tab${tabCount === 1 ? "" : "s"}?`;
  if (live.length === 1) {
    const [only] = live;
    const description =
      only.protocol === "local"
        ? `The shell in ${sessionLabel(only)} will be closed.`
        : `The connection to ${sessionLabel(only)} will be closed.`;
    return { title, description, confirmLabel: "Close" };
  }
  const names = live.map(sessionLabel);
  const shown = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
  return { title, description: `${live.length} live sessions will be closed: ${shown}.`, confirmLabel: "Close" };
}

export function closeDocumentPrompt(name: string): ClosePrompt {
  return {
    title: `Close ${name} without saving?`,
    description: "Your changes haven't been saved to the server and will be lost.",
    confirmLabel: "Discard Changes",
  };
}

export function reloadDocumentPrompt(name: string): ClosePrompt {
  return {
    title: `Reload ${name}?`,
    description: "Your unsaved changes will be replaced by the server's copy.",
    confirmLabel: "Discard and Reload",
  };
}

/** Closing session tabs that have files with unsaved changes. Also stands in for the live-session prompt. */
export function discardDocumentsPrompt(names: readonly string[]): ClosePrompt {
  const shown = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
  return {
    title: names.length === 1 ? "Discard unsaved changes?" : `Discard changes to ${names.length} files?`,
    description: `Not saved to the server: ${shown}. Closing the session loses these changes.`,
    confirmLabel: "Discard and Close",
  };
}

export type TerminalCloseTarget =
  | { kind: "pane" }
  | { kind: "tab"; label: string; shells: number }
  /** Close Other Tabs in a session's terminal tab bar. */
  | { kind: "tabs"; count: number; shells: number };

/** A terminal tab (all its panes), several tabs, or one split pane with a running shell. */
export function closeTerminalPrompt(what: TerminalCloseTarget): ClosePrompt {
  if (what.kind === "pane") {
    return { title: "Close this pane?", description: "Its shell will be closed.", confirmLabel: "Close" };
  }
  if (what.kind === "tabs") {
    return {
      title: `Close ${what.count} terminal tab${what.count === 1 ? "" : "s"}?`,
      description:
        what.shells === 1 ? "One running shell will be closed." : `${what.shells} running shells will be closed.`,
      confirmLabel: "Close",
    };
  }
  return {
    title: `Close ${what.label}?`,
    description: what.shells > 1 ? `Its ${what.shells} shells will be closed.` : "Its shell will be closed.",
    confirmLabel: "Close",
  };
}

export const RESET_TERMINAL_PROMPT: ClosePrompt = {
  title: "Reset this terminal?",
  description: "The shell will be closed and a new one started. Anything running in it stops.",
  confirmLabel: "Reset",
};
