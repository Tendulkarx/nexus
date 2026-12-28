/**
 * transfer:checkConflicts — which transfer targets already exist on the
 * destination side, so the renderer can ask before overwriting.
 *
 * Remote targets are found by listing each parent folder once (works the same
 * for SFTP and FTP, which has no portable stat); local targets are lstat'ed.
 * Those found are then stat'ed, the way a transfer checks its destination
 * (transfer-manager.ts), so the two agree on size and time.
 * A folder that doesn't exist (or can't be listed) shows no conflicts here:
 * the transfer looks at its destination itself, and stops to ask if it can't.
 */
import * as fsp from "fs/promises";
import * as posix from "path/posix";

import { mapLimit } from "./concurrency.js";
import type { BaseSession } from "./sessions/base-session.js";

import type {
  TransferCheckConflictsRequest,
  TransferCheckConflictsResult,
  TransferConflict,
} from "@shared/ipc-contract";

const STAT_CONCURRENCY = 16;

type ListingSession = Pick<BaseSession, "list" | "stat">;

export async function checkRemoteConflicts(session: ListingSession, targets: string[]): Promise<TransferConflict[]> {
  const byParent = new Map<string, Set<string>>();
  for (const target of targets) {
    const parent = posix.dirname(target);
    const names = byParent.get(parent) ?? new Set<string>();
    names.add(posix.basename(target));
    byParent.set(parent, names);
  }
  const found = new Map<string, TransferConflict>();
  await mapLimit([...byParent], STAT_CONCURRENCY, async ([parent, names]) => {
    let entries;
    try {
      entries = (await session.list(parent)).entries;
    } catch {
      return; // missing or unreadable: the transfer finds out which
    }
    await mapLimit(
      entries.filter((entry) => names.has(entry.name)),
      STAT_CONCURRENCY,
      async (entry) => {
        const target = posix.join(parent, entry.name);
        const stamp = await session.stat(target).catch(() => null);
        const { size, mtime, isDir } = stamp ?? entry;
        found.set(target, { target, size, mtime, isDir });
      },
    );
  });
  // Keep the caller's order (and each target's exact spelling).
  return targets.flatMap((t) => {
    const hit = found.get(posix.join(posix.dirname(t), posix.basename(t)));
    return hit ? [{ ...hit, target: t }] : [];
  });
}

export async function checkLocalConflicts(targets: string[]): Promise<TransferConflict[]> {
  const results = await mapLimit(targets, STAT_CONCURRENCY, async (target): Promise<TransferConflict | null> => {
    try {
      const st = await fsp.stat(target);
      return { target, size: st.size, mtime: st.mtimeMs, isDir: st.isDirectory() };
    } catch {
      try {
        // A dangling symlink still occupies the name.
        const lst = await fsp.lstat(target);
        return { target, size: lst.size, mtime: lst.mtimeMs, isDir: false };
      } catch {
        return null;
      }
    }
  });
  return results.filter((r): r is TransferConflict => r !== null);
}

export async function checkTransferConflicts(
  request: TransferCheckConflictsRequest,
  getSession: (sessionId: string) => ListingSession,
): Promise<TransferCheckConflictsResult> {
  const targets = [...new Set(request.items.map((i) => i.target))];
  if (targets.length === 0) return { conflicts: [] };
  const conflicts =
    request.direction === "upload"
      ? await checkRemoteConflicts(getSession(request.sessionId), targets)
      : await checkLocalConflicts(targets);
  return { conflicts };
}
