/**
 * Turns a failed session:connect into words a person can act on. Errors arrive
 * as raw library text ("connect: getConnection: All configured authentication
 * methods failed"), which reads like a crash in a toast that vanishes.
 */
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { errorMessage } from "@shared/error-message";

export interface ConnectErrorMessage {
  title: string;
  /** What to try next, when we can tell. */
  hint?: string;
  /** Offer to open the connection's editor: the fix is in its settings. */
  suggestEdit: boolean;
  /** The user cancelled a sign-in prompt: nothing went wrong, so show nothing. */
  cancelled?: boolean;
}

const AUTH_HINT: Record<ConnectionProfileDTO["authType"], string> = {
  password:
    "Check the username and password. Many Linux servers only accept SSH keys; if this one does, edit the connection and set Method to Private key or SSH agent.",
  key: "Check the username, and that the server has this key in ~/.ssh/authorized_keys.",
  agent:
    "Check the username, that your SSH agent (or 1Password) is running and unlocked, and that it holds a key the server has in ~/.ssh/authorized_keys.",
};

export function describeConnectFailure(
  raw: unknown,
  profile: Pick<ConnectionProfileDTO, "name" | "host" | "port" | "authType">,
): ConnectErrorMessage {
  // Strip Electron's "Error invoking remote method …: Error:" wrapper before matching or showing.
  const text = errorMessage(raw);
  const where = `${profile.host}:${profile.port}`;
  const name = profile.name.trim() || profile.host;
  if (/Sign-in cancelled/i.test(text)) {
    return { title: "Sign-in cancelled", suggestEdit: false, cancelled: true };
  }
  if (/SSH agent|SSH_AUTH_SOCK|agent\.sock/i.test(text) && /not|no |unavailable|isn't|couldn't/i.test(text)) {
    return {
      title: `Couldn't reach your SSH agent for ${name}`,
      hint: "Start ssh-agent or the 1Password SSH agent, or edit the connection to sign in with a password or key file.",
      suggestEdit: true,
    };
  }
  if (/All configured authentication methods failed|authentication failed|Permission denied/i.test(text)) {
    return {
      title: `${name} refused the sign-in`,
      hint: AUTH_HINT[profile.authType] ?? AUTH_HINT.password,
      suggestEdit: true,
    };
  }
  if (/ECONNREFUSED/.test(text)) {
    return {
      title: `Nothing is accepting connections on ${where}`,
      hint: "Check the port, and that the service is running.",
      suggestEdit: true,
    };
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(text)) {
    return {
      title: `Couldn't find ${profile.host}`,
      hint: "Check the host name, or use its IP address.",
      suggestEdit: true,
    };
  }
  if (/ETIMEDOUT|Timed out|EHOSTUNREACH|ENETUNREACH/i.test(text)) {
    return {
      title: `${where} didn't answer`,
      hint: "The machine may be off, asleep, or behind a firewall.",
      suggestEdit: false,
    };
  }
  // Unknown: show the library's own text, minus the IPC wrapper.
  return { title: text, suggestEdit: false };
}
