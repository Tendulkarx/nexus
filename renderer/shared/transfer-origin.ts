/**
 * Which server a transfer belongs to, and whether an open session goes to that same server. A retry may run on a
 * different session than the one that started the transfer (after a reconnect or a restart), so both sides check
 * this: the renderer to pick a session, main before it copies anything. Pure, tested.
 */
import type { Protocol, SessionInfo, TransferItem, TransferOrigin } from "./ipc-contract";

const FILE_PROTOCOLS: Partial<Record<SessionInfo["protocol"], string>> = {
  ssh: "ssh",
  sftp: "ssh",
  ftp: "ftp",
  ftps: "ftps",
};

/** Null for sessions without files. */
export function originOf(info: SessionInfo): TransferOrigin | null {
  if (!FILE_PROTOCOLS[info.protocol]) return null;
  return {
    profileId: info.profileId ?? null,
    name: info.name,
    protocol: info.protocol as Protocol,
    host: info.host,
    port: info.port ?? null,
    username: info.username,
    jumpHost: info.jumpHost ?? null,
  };
}

/**
 * Same address, account and route. Not the profile id: an edited profile can point somewhere else, and the same
 * private address behind another jump host is another machine.
 */
export function sameServer(a: TransferOrigin, b: TransferOrigin): boolean {
  return (
    FILE_PROTOCOLS[a.protocol] === FILE_PROTOCOLS[b.protocol] &&
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.port === b.port &&
    a.username === b.username &&
    a.jumpHost === b.jumpHost
  );
}

/** Groups transfers of one server, whichever session ran them. */
export function originKey(o: TransferOrigin): string {
  return JSON.stringify([FILE_PROTOCOLS[o.protocol], o.host.toLowerCase(), o.port, o.username, o.jumpHost]);
}

/** "deploy@web-1". */
export function originAddress(o: Pick<TransferOrigin, "username" | "host">): string {
  return o.username ? `${o.username}@${o.host}` : o.host;
}

/** The session a retry should use out of `sessions`, or null. Its own session first. */
export function pickSession(
  item: Pick<TransferItem, "sessionId" | "origin">,
  sessions: readonly SessionInfo[],
): SessionInfo | null {
  const files = sessions.filter((s) => s.kind === "file");
  const own = files.find((s) => s.sessionId === item.sessionId);
  if (own) return own;
  const { origin } = item;
  if (!origin) return null;
  return (
    files.find((s) => {
      const theirs = originOf(s);
      return theirs !== null && sameServer(theirs, origin);
    }) ?? null
  );
}
