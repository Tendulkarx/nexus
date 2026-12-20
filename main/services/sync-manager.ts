/**
 * Local<->remote directory sync (WinSCP-style). Recursively diffs a local and
 * remote directory tree and computes/executes a plan of uploads, downloads,
 * and (opt-in) deletions. Upload/download actions run through TransferManager
 * so they share its queueing, progress, and cancellation with manual
 * transfers; deletions are simple one-shot operations with no meaningful
 * progress to track.
 */
import * as nodePath from "path";
import * as path from "path/posix";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { createLimiter, mapLimit } from "./concurrency.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { localFsService } from "./local-fs.js";
import { notify } from "./notification-service.js";
import { isSafeEntryName, isSafeRelPath, resolveLocalInside, resolveRemoteInside } from "./path-containment.js";
import { sessionManager } from "./session-manager.js";
import { looksLikeTextByName, PREVIEW_MAX_BYTES, toTextPreview } from "./text-utils.js";
import { transferManager } from "./transfer-manager.js";
import type { BaseSession } from "./sessions/base-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  SyncDiffRequest,
  SyncDiffResult,
  SyncExecuteRequest,
  SyncExecuteResult,
  SyncMode,
  SyncPlanEntry,
  SyncPlanRequest,
  SyncPlanResult,
  SyncProgressEvent,
  TransferItem,
} from "@shared/ipc-contract";

/** SFTP/FTP servers commonly only report mtime to the second — tolerate small skew rather than treating clock-resolution noise as a real difference. */
const MTIME_TOLERANCE_MS = 2_000;

export interface SyncFileEntry {
  /** posix-relative path from the sync root, e.g. "sub/dir/file.txt" — always a file, never a directory. */
  relPath: string;
  size: number;
  /** epoch ms */
  mtime: number;
}

export interface SyncPlanOptions {
  mode: SyncMode;
  deleteOrphans: boolean;
}

function filesSame(a: SyncFileEntry, b: SyncFileEntry): boolean {
  return a.size === b.size && Math.abs(a.mtime - b.mtime) <= MTIME_TOLERANCE_MS;
}

/**
 * Whether a plan entry with a copy on both sides is eligible for the
 * "view diff" option: text-like by name and under the same size cap the
 * quick editor uses (main/services/text-utils.ts). The other side's exact
 * size isn't known at plan time, so this is a pre-fetch heuristic — diffEntry()
 * still caps each read and reports truncated/isBinary from the real bytes.
 */
export function isDiffEligible(relPath: string, size: number): boolean {
  return size <= PREVIEW_MAX_BYTES && looksLikeTextByName(relPath);
}

/**
 * Pure diff-then-plan step: given a flat file listing for each side, decides
 * what to do with every path. No filesystem/network access, which makes it
 * easy to unit test with fabricated entries — see sync-manager.test.ts.
 */
export function computeSyncPlan(
  localEntries: SyncFileEntry[],
  remoteEntries: SyncFileEntry[],
  options: SyncPlanOptions,
): SyncPlanEntry[] {
  const localByPath = new Map(localEntries.map((e) => [e.relPath, e]));
  const remoteByPath = new Map(remoteEntries.map((e) => [e.relPath, e]));
  const allPaths = new Set([...localByPath.keys(), ...remoteByPath.keys()]);
  const plan: SyncPlanEntry[] = [];

  for (const relPath of allPaths) {
    const local = localByPath.get(relPath);
    const remote = remoteByPath.get(relPath);

    if (local && !remote) {
      // Nothing on the other side to diff against.
      if (options.mode === "download") {
        if (options.deleteOrphans) {
          plan.push({ relPath, action: "delete-local", size: local.size, detail: "only on local", canDiff: false });
        }
      } else {
        plan.push({ relPath, action: "upload", size: local.size, detail: "only on local", canDiff: false });
      }
      continue;
    }

    if (!local && remote) {
      if (options.mode === "upload") {
        if (options.deleteOrphans) {
          plan.push({ relPath, action: "delete-remote", size: remote.size, detail: "only on remote", canDiff: false });
        }
      } else {
        plan.push({ relPath, action: "download", size: remote.size, detail: "only on remote", canDiff: false });
      }
      continue;
    }

    if (local && remote) {
      if (filesSame(local, remote)) continue;

      if (options.mode === "upload") {
        if (local.mtime > remote.mtime + MTIME_TOLERANCE_MS) {
          plan.push({
            relPath,
            action: "upload",
            size: local.size,
            detail: "local is newer",
            canDiff: isDiffEligible(relPath, local.size),
          });
        }
        continue;
      }

      if (options.mode === "download") {
        if (remote.mtime > local.mtime + MTIME_TOLERANCE_MS) {
          plan.push({
            relPath,
            action: "download",
            size: remote.size,
            detail: "remote is newer",
            canDiff: isDiffEligible(relPath, remote.size),
          });
        }
        continue;
      }

      // Two-way, without a stored "last synced" baseline: there's no reliable
      // way to tell whether only one side changed or both did, so any
      // both-sides-differ case is surfaced as a conflict for the user to
      // resolve by hand rather than guessing a winner and risking data loss.
      plan.push({
        relPath,
        action: "conflict",
        size: local.size,
        detail: "changed on both sides",
        canDiff: isDiffEligible(relPath, local.size),
      });
    }
  }

  return plan.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Sync entries executed at once (transfers still also queue per session in TransferManager). */
export const SYNC_POOL_SIZE = 3;
/** Folders listed at once while walking either tree. */
export const SYNC_WALK_CONCURRENCY = 8;

const SYNC_ACTIONS = new Set<SyncPlanEntry["action"]>(["upload", "download", "delete-local", "delete-remote", "conflict"]);

/**
 * Plan entries come back from the renderer, so each is re-validated: a known
 * action and a relative path whose segments are all plain names. The real
 * containment check happens again when the path is joined onto a root.
 */
export function validatePlanEntry(raw: unknown): SyncPlanEntry {
  if (typeof raw !== "object" || raw === null) throw new Error("Invalid sync entry");
  const entry = raw as Partial<SyncPlanEntry>;
  if (typeof entry.relPath !== "string" || !isSafeRelPath(entry.relPath)) {
    throw new Error(`Refusing unsafe sync path "${String(entry.relPath)}"`);
  }
  if (typeof entry.action !== "string" || !SYNC_ACTIONS.has(entry.action)) {
    throw new Error(`Invalid sync action for "${entry.relPath}"`);
  }
  return {
    relPath: entry.relPath,
    action: entry.action,
    size: typeof entry.size === "number" && entry.size >= 0 ? entry.size : 0,
    detail: typeof entry.detail === "string" ? entry.detail : "",
    canDiff: entry.canDiff === true,
  };
}

interface RunState {
  canceled: boolean;
  transferIds: Set<string>;
}

class SyncCanceledError extends Error {
  constructor() {
    super("Sync canceled");
  }
}

export class SyncManager {
  private runs = new Map<string, RunState>();

  async plan(request: SyncPlanRequest): Promise<SyncPlanResult> {
    const session = sessionManager.get(request.sessionId);
    const [localEntries, remoteEntries] = await Promise.all([
      this.walkLocal(request.localRoot),
      this.walkRemote(session, request.remoteRoot),
    ]);
    const entries = computeSyncPlan(localEntries, remoteEntries, {
      mode: request.mode,
      deleteOrphans: request.deleteOrphans,
    });
    return { entries };
  }

  /** Fetches both sides' full text for one plan entry, on demand, for the plan-preview's "view diff" option. */
  async diffEntry(request: SyncDiffRequest): Promise<SyncDiffResult> {
    const session = sessionManager.get(request.sessionId);
    const localPath = resolveLocalInside(request.localRoot, request.relPath);
    const remotePath = resolveRemoteInside(request.remoteRoot, request.relPath);
    const [localBuffer, remoteBuffer] = await Promise.all([
      localFsService.readFile(localPath, PREVIEW_MAX_BYTES),
      session.readFile(remotePath, PREVIEW_MAX_BYTES),
    ]);
    return { local: toTextPreview(localBuffer), remote: toTextPreview(remoteBuffer) };
  }

  /** Stops scheduling more entries of a running sync:execute and cancels its in-flight transfers. */
  cancel(syncId: string): void {
    const run = this.runs.get(syncId);
    if (!run) return;
    run.canceled = true;
    for (const transferId of run.transferIds) transferManager.cancel(transferId);
  }

  async execute(request: SyncExecuteRequest): Promise<SyncExecuteResult> {
    const session = sessionManager.get(request.sessionId);
    const entries = request.entries;
    const total = entries.length;
    const syncId = request.syncId;
    const run: RunState = { canceled: false, transferIds: new Set() };
    if (syncId) {
      if (this.runs.has(syncId)) throw new Error(`A sync with id ${syncId} is already running`);
      this.runs.set(syncId, run);
    }
    let completed = 0;
    const failed: SyncExecuteResult["failed"] = [];
    // One mkdir per folder per run, shared by every entry that needs it.
    const ensured = new Map<string, Promise<void>>();

    try {
      await mapLimit(entries, SYNC_POOL_SIZE, async (raw) => {
        if (run.canceled) return;
        const relPath = typeof (raw as SyncPlanEntry)?.relPath === "string" ? (raw as SyncPlanEntry).relPath : "?";
        try {
          const entry = validatePlanEntry(raw);
          await this.executeEntry(session, request.localRoot, request.remoteRoot, entry, run, ensured);
        } catch (err) {
          if (err instanceof SyncCanceledError || run.canceled) return;
          const message = err instanceof Error ? err.message : String(err);
          logger.warn("sync-manager", "Sync entry failed", { relPath, message });
          failed.push({ relPath, message });
        }
        completed++;
        emitToRenderer(IPC.sync.progress, {
          completed,
          total,
          relPath,
          ...(syncId ? { syncId } : {}),
        } satisfies SyncProgressEvent);
      });
    } finally {
      if (syncId) this.runs.delete(syncId);
    }

    // One summary per sync run rather than one per file — the individual
    // transfers that make it up run silently (see runTransfer below).
    if (run.canceled) {
      const message = `Sync canceled after ${completed} of ${total} item(s)`;
      activityLog
        .record("sync-done", message)
        .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
    } else if (total > 0) {
      if (failed.length > 0) {
        const message = `Sync finished with ${failed.length} of ${total} item(s) failed`;
        activityLog
          .record("sync-done", message)
          .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
        void notify("Sync finished with errors", message);
      } else {
        const message = `Sync completed: ${completed} item(s)`;
        activityLog
          .record("sync-done", message)
          .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
        void notify("Sync complete", message);
      }
    }

    return { completed, total, failed, ...(run.canceled ? { canceled: true } : {}) };
  }

  private async executeEntry(
    session: BaseSession,
    localRoot: string,
    remoteRoot: string,
    entry: SyncPlanEntry,
    run: RunState,
    ensured: Map<string, Promise<void>>,
  ): Promise<void> {
    const localPath = resolveLocalInside(localRoot, entry.relPath);
    const remotePath = resolveRemoteInside(remoteRoot, entry.relPath);

    switch (entry.action) {
      case "upload":
        await this.ensureDir(ensured, `r:${path.dirname(remotePath)}`, () => session.mkdir(path.dirname(remotePath)));
        await this.runTransfer("upload", session, localPath, remotePath, entry, run);
        return;
      case "download":
        await this.ensureDir(ensured, `l:${nodePath.dirname(localPath)}`, () =>
          localFsService.mkdir(nodePath.dirname(localPath)),
        );
        await this.runTransfer("download", session, localPath, remotePath, entry, run);
        return;
      case "delete-local":
        await localFsService.delete(localPath, false);
        return;
      case "delete-remote":
        await session.delete(remotePath, false);
        return;
      case "conflict":
        throw new Error("Conflicts must be resolved manually and are never executed");
    }
  }

  /** Best-effort — a real permission/network error still surfaces from the transfer that follows. */
  private ensureDir(ensured: Map<string, Promise<void>>, key: string, make: () => Promise<void>): Promise<void> {
    let pending = ensured.get(key);
    if (!pending) {
      pending = make().catch(() => undefined);
      ensured.set(key, pending);
    }
    return pending;
  }

  private async runTransfer(
    direction: "upload" | "download",
    session: BaseSession,
    localPath: string,
    remotePath: string,
    entry: SyncPlanEntry,
    run: RunState,
  ): Promise<void> {
    if (run.canceled) throw new SyncCanceledError();
    const { transferId, done } = transferManager.startTracked(
      direction,
      session.info.sessionId,
      localPath,
      remotePath,
      { silent: true },
    );
    run.transferIds.add(transferId);
    const item: TransferItem = {
      transferId,
      sessionId: session.info.sessionId,
      direction,
      name: path.basename(entry.relPath),
      localPath,
      remotePath,
      status: "queued",
      transferred: 0,
      total: entry.size,
      bytesPerSec: 0,
    };
    emitToRenderer(IPC.transfer.queued, item);

    try {
      const result = await done;
      if (result.canceled && run.canceled) throw new SyncCanceledError();
      if (!result.ok) throw new Error(result.message ?? "Transfer failed");
    } finally {
      run.transferIds.delete(transferId);
    }
  }

  private async walkLocal(root: string): Promise<SyncFileEntry[]> {
    const results: SyncFileEntry[] = [];
    const limit = createLimiter(SYNC_WALK_CONCURRENCY);
    const visit = async (relBase: string): Promise<void> => {
      const listing = await limit(() => localFsService.list(relBase ? resolveLocalInside(root, relBase) : root));
      const subdirs: string[] = [];
      for (const entry of listing.entries) {
        if (!isSafeEntryName(entry.name)) continue;
        const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
        // Don't recurse into symlinked directories — a self- or mutually-referential
        // symlink chain would otherwise recurse forever.
        if (entry.isDir && !entry.symlink) subdirs.push(relPath);
        else if (!entry.isDir) results.push({ relPath, size: entry.size, mtime: entry.mtime });
      }
      await Promise.all(subdirs.map(visit));
    };
    await visit("");
    return results;
  }

  private async walkRemote(session: BaseSession, root: string): Promise<SyncFileEntry[]> {
    const results: SyncFileEntry[] = [];
    const limit = createLimiter(SYNC_WALK_CONCURRENCY);
    const visit = async (relBase: string): Promise<void> => {
      const listing = await limit(() => session.list(relBase ? resolveRemoteInside(root, relBase) : root));
      const subdirs: string[] = [];
      for (const entry of listing.entries) {
        // Server-supplied names: one called "../x" must never become a path outside the roots.
        if (!isSafeEntryName(entry.name)) {
          if (entry.name !== "." && entry.name !== "..") {
            logger.warn("sync-manager", "Skipping remote entry with an unsafe name", { name: entry.name });
          }
          continue;
        }
        const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDir && !entry.symlink) subdirs.push(relPath);
        else if (!entry.isDir) results.push({ relPath, size: entry.size, mtime: entry.mtime });
      }
      await Promise.all(subdirs.map(visit));
    };
    await visit("");
    return results;
  }
}

export const syncManager = new SyncManager();
