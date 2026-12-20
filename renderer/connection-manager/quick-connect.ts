/**
 * Quick Connect's form rules: pure, so they're unit tested.
 */
import type { ConnectionInput, Protocol } from "@shared/ipc-contract";
import { defaultPort } from "@shared/protocols";

export interface QuickConnectDraft {
  protocol: Protocol;
  host: string;
  port: string;
  username: string;
}

/** Why the draft can't connect yet, or null. Telnet may leave the user blank (it's typed at the login prompt). */
export function quickConnectProblem(draft: QuickConnectDraft): string | null {
  if (!draft.host.trim()) return "Enter a host";
  if (/\s/.test(draft.host.trim())) return "Host names can't contain spaces";
  const port = draft.port.trim();
  if (port && !isValidPort(port)) return "Port must be 1–65535";
  if (!draft.username.trim() && draft.protocol !== "telnet") return "Enter a username";
  return null;
}

export function isValidPort(text: string): boolean {
  if (!/^\d+$/.test(text.trim())) return false;
  const n = Number(text);
  return n >= 1 && n <= 65535;
}

/** Accepts "user@host" or "host:port" typed into the host field. */
export function splitHostInput(raw: string): { host: string; username?: string; port?: string } {
  let host = raw.trim();
  let username: string | undefined;
  let port: string | undefined;
  const at = host.lastIndexOf("@");
  if (at > 0) {
    username = host.slice(0, at);
    host = host.slice(at + 1);
  }
  // host:port, but not a bare IPv6 address.
  const m = /^([^:[\]]+):(\d+)$/.exec(host);
  if (m) {
    host = m[1]!;
    port = m[2];
  }
  return { host, username, port };
}

/** The unsaved profile session:connect receives. */
export function toQuickConnectInput(draft: QuickConnectDraft): ConnectionInput {
  const host = draft.host.trim();
  const username = draft.username.trim();
  return {
    name: username ? `${username}@${host}` : host,
    protocol: draft.protocol,
    host,
    port: isValidPort(draft.port) ? Number(draft.port) : defaultPort(draft.protocol),
    username,
    authType: "password",
    tags: [],
    folderId: null,
    defaultRemotePath: null,
    color: null,
  };
}
