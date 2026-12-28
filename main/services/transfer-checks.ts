/**
 * What a transfer knew about its source and destination, and whether a later attempt may still go ahead. Size and
 * modification time identify a version here (hashing both ends would mean copying the file twice), so a change that
 * keeps both isn't seen; docs/transfers.md lists what each protocol reports.
 */
import * as fsp from "fs/promises";

import { errorMessage, friendlyFsError } from "../../renderer/shared/error-message.js";
import type { TransferFileStamp, TransferRetryConflict } from "@shared/ipc-contract";

/** undefined: never checked. null: checked, nothing there. */
export type KnownFile = TransferFileStamp | null | undefined;

/** What a check found just now. */
export type FoundFile = { kind: "present"; stamp: TransferFileStamp } | { kind: "absent" } | { kind: "unknown" };

export interface TransferExpectation {
  source?: KnownFile;
  destination?: KnownFile;
}

/** Ends a transfer as "conflict" rather than "error". */
export class TransferConflictError extends Error {
  constructor(readonly conflict: TransferRetryConflict) {
    super(conflictMessage(conflict));
    this.name = "TransferConflictError";
  }
}

export function conflictMessage(conflict: TransferRetryConflict): string {
  switch (conflict.reason) {
    case "destination-exists":
      return "A file is already at the destination.";
    case "destination-changed":
      return "The destination changed since this transfer was started.";
    case "destination-unverified":
      return "Couldn't check what's at the destination, so nothing was replaced.";
    case "source-changed":
      return "The source changed since this transfer was started.";
  }
}

/** Follows a symlink; a dangling one still occupies the name. */
export async function stampLocal(filePath: string): Promise<TransferFileStamp | null> {
  for (const read of [fsp.stat, fsp.lstat]) {
    try {
      const st = await read(filePath);
      return { size: st.size, mtime: st.mtimeMs, isDir: st.isDirectory() };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    }
  }
  return null;
}

export function toFound(stamp: TransferFileStamp | null): FoundFile {
  return stamp ? { kind: "present", stamp } : { kind: "absent" };
}

export function stampOf(found: FoundFile): TransferFileStamp | null {
  return found.kind === "present" ? found.stamp : null;
}

/** Without a modification time there's no telling whether a file of the same size is the same file. */
function sameFile(known: TransferFileStamp, now: TransferFileStamp): "same" | "different" | "unknown" {
  if (known.size !== now.size || known.isDir !== now.isDir) return "different";
  if (known.mtime === 0 || now.mtime === 0) return "unknown";
  return known.mtime === now.mtime ? "same" : "different";
}

/**
 * Whether replacing what's at the destination now needs the user's say-so. Nothing there means nothing to lose, but
 * a destination that couldn't be looked at may hold anything, so that always asks unless the user has accepted it
 * (`unverifiedOk`). So does one that had a modification time and no longer reports it. `strict` (retries) also asks
 * when there never was a time to compare; a first attempt then goes by the size, which is all the user was shown.
 */
export function destinationConflict(
  expected: KnownFile,
  found: FoundFile,
  strict: boolean,
  unverifiedOk = false,
): TransferRetryConflict["reason"] | null {
  if (found.kind === "absent") return null;
  if (found.kind === "unknown") return unverifiedOk ? null : "destination-unverified";
  if (expected === undefined) return strict ? "destination-exists" : null;
  if (expected === null) return "destination-exists";
  switch (sameFile(expected, found.stamp)) {
    case "same":
      return null;
    case "different":
      return "destination-changed";
    case "unknown":
      return (strict || expected.mtime !== 0) && !unverifiedOk ? "destination-unverified" : null;
  }
}

/**
 * Whether the source is still the one that was queued. "unverified" means it could be compared before and can't now;
 * a source that never had a modification time is held to its size alone, or nothing could be copied from its server.
 * One that has gone is left to the caller.
 */
export function checkSource(expected: KnownFile, found: FoundFile): "changed" | "unverified" | null {
  if (!expected || found.kind === "absent") return null;
  if (found.kind === "unknown") return "unverified";
  switch (sameFile(expected, found.stamp)) {
    case "same":
      return null;
    case "different":
      return "changed";
    case "unknown":
      return expected.mtime === 0 ? null : "unverified";
  }
}

/** Both sides as the user reviewed them (null: nothing there). */
export interface ReviewedFiles {
  source: TransferFileStamp | null;
  destination: TransferFileStamp | null;
}

/** The source couldn't be compared, so it can't be shown to still be what was queued or approved. */
export class ReviewUnverifiedError extends Error {
  constructor() {
    super("Couldn't check whether the source changed.");
  }
}

function compareReviewed(known: TransferFileStamp | null, found: FoundFile): "same" | "different" | "unknown" {
  if (found.kind === "unknown") return "unknown";
  if (known === null || found.kind === "absent") {
    return known === null && found.kind === "absent" ? "same" : "different";
  }
  return sameFile(known, found.stamp);
}

/**
 * Throws unless both sides are still as reviewed. Stricter than a retry: a destination that has gone, or a source
 * that changed, is no longer what was approved. A source that can't be compared is let through only when nothing is
 * at the destination, since then nothing can be lost.
 */
export function assertReviewed(reviewed: ReviewedFiles, source: FoundFile, destination: FoundFile): void {
  const conflict = (reason: TransferRetryConflict["reason"]) =>
    new TransferConflictError({ reason, source: stampOf(source), destination: stampOf(destination) });
  const there = compareReviewed(reviewed.destination, destination);
  if (there === "different") {
    throw conflict(reviewed.destination === null ? "destination-exists" : "destination-changed");
  }
  if (there === "unknown") throw conflict("destination-unverified");
  const from = compareReviewed(reviewed.source, source);
  if (from === "different") throw conflict("source-changed");
  if (from === "unknown" && reviewed.destination !== null) {
    throw new ReviewUnverifiedError();
  }
}

const INTERRUPTED =
  /No response from server|Channel closed|Client is closed|FIN packet|Timeout \(|Keepalive timeout|ETIMEDOUT|EPIPE|ENETDOWN|ENETUNREACH|EHOSTUNREACH/i;

/** The connection went away, as opposed to the server refusing something. */
export function isInterruption(err: unknown): boolean {
  return friendlyFsError(err).kind === "disconnected" || INTERRUPTED.test(errorMessage(err));
}
