/**
 * What version of a remote file an edit was based on, and whether saving over
 * the file would lose someone else's change.
 *
 * A version is a hash of the contents, not size and mtime: SFTP times are
 * whole seconds, FTP listings are often to the minute (or have no time at
 * all) and MDTM is optional, so metadata can miss a change on every protocol.
 * Reading the file back works the same on all of them. When it can't be read,
 * nothing is known about it, and only the user can decide to overwrite it.
 */
import { createHash } from "crypto";

import { PREVIEW_MAX_BYTES } from "./text-utils.js";

import type { BaseSession } from "./sessions/base-session.js";
import type { EditConflict } from "@shared/ipc-contract";

/** The version of a file that isn't there. */
export const MISSING_VERSION = "missing";
/** Never read more than this to check a version, whatever size the caller claims. */
const MAX_CHECK_BYTES = 64 * 1024 * 1024;
const SFTP_NO_SUCH_FILE = 2;

export type RemoteState =
  /** `version` is null when the file is bigger than expected, so only part of it was read: changed, but not pinned down. */
  | { kind: "present"; version: string | null }
  | { kind: "missing" }
  | { kind: "unknown"; detail: string };

export function versionFor(hash: string, size: number): string {
  return `sha256:${hash}:${size}`;
}

export function contentVersion(data: Buffer): string {
  return versionFor(createHash("sha256").update(data).digest("hex"), data.length);
}

function versionSize(version: string): number {
  const size = Number(/^sha256:[0-9a-f]+:(\d+)$/.exec(version)?.[1] ?? 0);
  return Number.isFinite(size) ? size : 0;
}

/**
 * Only SFTP says "no such file" unambiguously. FTP's 550 covers a missing file, a folder and
 * a refused read alike, so it counts as unknown.
 */
export function isMissingFileError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === SFTP_NO_SUCH_FILE || code === "ENOENT";
}

export function stateFromError(err: unknown): RemoteState {
  if (isMissingFileError(err)) return { kind: "missing" };
  return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
}

/** Thrown by the check right before a save replaces the file: nothing was replaced. */
export class SaveConflictError extends Error {
  constructor(readonly conflict: EditConflict) {
    super("The file on the server isn't the one this edit started from.");
    this.name = "SaveConflictError";
  }
}

/** Reads the remote file to find its version, with room for anything the size of `expectedVersion`. */
export async function readRemoteState(
  session: Pick<BaseSession, "readFile">,
  remotePath: string,
  expectedVersion: string,
): Promise<RemoteState> {
  const limit = Math.min(Math.max(PREVIEW_MAX_BYTES, versionSize(expectedVersion)), MAX_CHECK_BYTES) + 1;
  try {
    const data = await session.readFile(remotePath, limit);
    return { kind: "present", version: data.length >= limit ? null : contentVersion(data) };
  } catch (err) {
    return stateFromError(err);
  }
}

/**
 * Why saving an edit based on `expectedVersion` needs the user's say-so, or null when it's safe.
 * `overwriteUnverified` is that say-so for a file whose version couldn't be determined; it never
 * covers a version that could.
 */
export function findConflict(
  current: RemoteState,
  expectedVersion: string,
  overwriteUnverified: boolean,
): EditConflict | null {
  switch (current.kind) {
    case "present":
      if (current.version === null) {
        return overwriteUnverified ? null : { reason: "changed", currentVersion: null };
      }
      return current.version === expectedVersion ? null : { reason: "changed", currentVersion: current.version };
    case "missing":
      return expectedVersion === MISSING_VERSION ? null : { reason: "missing", currentVersion: MISSING_VERSION };
    case "unknown":
      return overwriteUnverified ? null : { reason: "unverified", currentVersion: null, detail: current.detail };
  }
}
