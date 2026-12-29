/**
 * Local<->remote directory sync (WinSCP-style). Recursively diffs a local and
 * remote directory tree and computes/executes a plan of uploads, downloads,
 * and (opt-in) deletions. Upload/download actions run through TransferManager
 * so they share its queueing, progress, and cancellation with manual
 * transfers; deletions are simple one-shot operations with no meaningful
 * progress to track.
 *
 * Every plan entry carries what both sides looked like when compared. An entry
 * runs only while that still holds (assertReviewed), checked right before a
 * file is copied, replaced or deleted; otherwise it is reported as stale.
 *
 * Over FTP no local file is ever deleted for being missing on the server: a
 * listing can leave files out without saying so (see docs/transfers.md).
 */
import * as nodePath from "path";
import * as path from "path/posix";
import * as fsp from "fs/promises";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { createLimiter, mapLimit } from "./concurrency.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { localFsService } from "./local-fs.js";
import { contentVersion } from "./remote-version.js";
import { notify } from "./notification-service.js";
import { isSafeEntryName, isSafeRelPath, resolveLocalInside, resolveRemoteInside } from "./path-containment.js";
import { sessionManager } from "./session-manager.js";
import { looksLikeTextByName, PREVIEW_MAX_BYTES, toTextPreview } from "./text-utils.js";
import {
  assertReviewed,
  isInterruption,
  ReviewUnverifiedError,
  stampLocal,
  toFound,
  TransferConflictError,
  type FoundFile,
  type ReviewedFiles,
} from "./transfer-checks.js";
import { transferManager } from "./transfer-manager.js";
import type { BaseSession } from "./sessions/base-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import { originOf } from "../../renderer/shared/transfer-origin.js";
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
  SyncResolution,
  SyncReviewedEntry,
  TransferConflictReason,
  TransferFileStamp,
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
  /** size and mtime above are the link's own, not its target's. */
  symlink?: boolean;
}

export interface SyncPlanOptions {
  mode: SyncMode;
  deleteOrphans: boolean;
}

export const FTP_DELETE_MESSAGE =
  "Not deleted: an FTP server can leave files out of its listings, so Nexus can't be sure this one is gone from it.";

/** Whether a file missing from the server's listings really isn't there. FTP has no way to tell a full listing from a filtered or cut-off one. */
function listsEverything(session: BaseSession): boolean {
  return session.info.protocol !== "ftp" && session.info.protocol !== "ftps";
}

function listedStamp(entry: SyncFileEntry | undefined): TransferFileStamp | null {
  return entry ? { size: entry.size, mtime: entry.mtime, isDir: false } : null;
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
    const seen = { local: listedStamp(local), remote: listedStamp(remote) };

    if (local && !remote) {
      // Nothing on the other side to diff against.
      if (options.mode === "download") {
        if (options.deleteOrphans) {
          plan.push({
            relPath,
            action: "delete-local",
            size: local.size,
            detail: "only on local",
            canDiff: false,
            ...seen,
          });
        }
      } else {
        plan.push({ relPath, action: "upload", size: local.size, detail: "only on local", canDiff: false, ...seen });
      }
      continue;
    }

    if (!local && remote) {
      if (options.mode === "upload") {
        if (options.deleteOrphans) {
          plan.push({
            relPath,
            action: "delete-remote",
            size: remote.size,
            detail: "only on remote",
            canDiff: false,
            ...seen,
          });
        }
      } else {
        plan.push({
          relPath,
          action: "download",
          size: remote.size,
          detail: "only on remote",
          canDiff: false,
          ...seen,
        });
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
            ...seen,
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
            ...seen,
          });
        }
        continue;
      }

      // Two-way, without a stored "last synced" baseline: there's no reliable
      // way to tell whether only one side changed or both did, so any
      // both-sides-differ case is surfaced as a conflict for the user to
      // resolve rather than guessing a winner and risking data loss.
      plan.push({
        relPath,
        action: "conflict",
        size: local.size,
        detail: "changed on both sides",
        canDiff: isDiffEligible(relPath, local.size),
        ...seen,
      });
    }
  }

  return plan.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Sync entries executed at once (transfers still also queue per session in TransferManager). */
export const SYNC_POOL_SIZE = 3;
/** Folders listed at once while walking either tree. */
export const SYNC_WALK_CONCURRENCY = 8;
/** Refuse absurdly large trees rather than flooding the preview or transfer queue. */
export const MAX_SYNC_FILES = 50_000;

const SYNC_ACTIONS = new Set<SyncPlanEntry["action"]>([
  "upload",
  "download",
  "delete-local",
  "delete-remote",
  "conflict",
]);

const SYNC_RESOLUTIONS = new Set<SyncResolution>(["local", "remote", "skip"]);

function validateStamp(raw: unknown, relPath: string): TransferFileStamp | null {
  if (raw === null) return null;
  const stamp = raw as Partial<TransferFileStamp> | undefined;
  if (typeof stamp !== "object" || !Number.isFinite(stamp.size) || !Number.isFinite(stamp.mtime)) {
    throw new Error(`"${relPath}" has no record of what was compared. Preview the changes again.`);
  }
  if (stamp.isDir !== false) throw new Error(`"${relPath}" is a folder on one side`);
  return { size: stamp.size!, mtime: stamp.mtime!, isDir: false };
}

/** Which sides have to be there for an action to make sense: [local, remote]; null when either will do. */
const NEEDS: Record<SyncPlanEntry["action"], [boolean | null, boolean | null]> = {
  upload: [true, null],
  download: [null, true],
  "delete-local": [true, false],
  "delete-remote": [false, true],
  conflict: [true, true],
};

/**
 * Plan entries come back from the renderer, so each is re-validated: a known
 * action, a relative path whose segments are all plain names, and a record of
 * both sides that fits the action. The real containment check happens again
 * when the path is joined onto a root.
 */
export function validatePlanEntry(raw: unknown): SyncReviewedEntry {
  if (typeof raw !== "object" || raw === null) throw new Error("Invalid sync entry");
  const entry = raw as Partial<SyncReviewedEntry>;
  if (typeof entry.relPath !== "string" || !isSafeRelPath(entry.relPath)) {
    throw new Error(`Refusing unsafe sync path "${String(entry.relPath)}"`);
  }
  if (typeof entry.action !== "string" || !SYNC_ACTIONS.has(entry.action)) {
    throw new Error(`Invalid sync action for "${entry.relPath}"`);
  }
  if (entry.resolution !== undefined && !SYNC_RESOLUTIONS.has(entry.resolution)) {
    throw new Error(`Invalid conflict choice for "${entry.relPath}"`);
  }
  const local = validateStamp(entry.local, entry.relPath);
  const remote = validateStamp(entry.remote, entry.relPath);
  const [needsLocal, needsRemote] = NEEDS[entry.action];
  if (
    (needsLocal !== null && needsLocal !== (local !== null)) ||
    (needsRemote !== null && needsRemote !== (remote !== null))
  ) {
    throw new Error(`The sync action for "${entry.relPath}" doesn't fit what was compared`);
  }
  return {
    relPath: entry.relPath,
    action: entry.action,
    size: typeof entry.size === "number" && entry.size >= 0 ? entry.size : 0,
    detail: typeof entry.detail === "string" ? entry.detail : "",
    canDiff: entry.canDiff === true,
    local,
    remote,
    ...(entry.resolution && { resolution: entry.resolution }),
  };
}

/** A conflict nobody chose a side for. Anything malformed isn't one: it goes on to fail validation, visibly. */
function isSkippedConflict(raw: unknown): boolean {
  const entry = raw as Partial<SyncReviewedEntry> | null;
  return entry?.action === "conflict" && (entry.resolution === undefined || entry.resolution === "skip");
}

export const STALE_MESSAGE = "Changed since the preview, so it was left alone. Preview again to review it.";
export const UNVERIFIED_MESSAGE = "Couldn't check whether this changed since the preview, so it was left alone.";

/** The transfers' own wording is about when a transfer started, not about the preview. */
function staleMessage(reason: TransferConflictReason | undefined): string {
  return reason === undefined || reason === "destination-unverified" ? UNVERIFIED_MESSAGE : STALE_MESSAGE;
}

class StaleEntryError extends Error {}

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
    const planned = computeSyncPlan(localEntries, remoteEntries, {
      mode: request.mode,
      deleteOrphans: request.deleteOrphans,
    });
    const entries = listsEverything(session) ? planned : planned.filter((e) => e.action !== "delete-local");
    const keptLocal = planned.length - entries.length;
    return {
      entries: await this.stampEntries(session, request, entries, localEntries, remoteEntries),
      ...(keptLocal > 0 && { keptLocal }),
    };
  }

  /**
   * Makes the entries' stamps comparable with the checks made later. A listing already is, except for symlinks (it
   * describes the link, a check follows it) and FTP (its times are missing, coarser or offset), so those are looked up.
   *
   * An FTP listing can't show whether a file changed between being listed and being looked up, and a matching size
   * doesn't either. So the action is decided again from what the look-up found, which is also what gets reviewed.
   */
  private async stampEntries(
    session: BaseSession,
    { localRoot, remoteRoot, mode, deleteOrphans }: SyncPlanRequest,
    entries: SyncPlanEntry[],
    localEntries: SyncFileEntry[],
    remoteEntries: SyncFileEntry[],
  ): Promise<SyncPlanEntry[]> {
    const localByPath = new Map(localEntries.map((e) => [e.relPath, e]));
    const remoteLinks = new Set(remoteEntries.filter((e) => e.symlink).map((e) => e.relPath));
    const isFtp = !listsEverything(session);

    const lookUp = async (listed: TransferFileStamp, stat: () => Promise<TransferFileStamp | null>) => {
      try {
        const now = await stat();
        if (now) return now;
      } catch (err) {
        if (isInterruption(err)) throw err;
      }
      return { ...listed, mtime: 0 }; // can't be told, so it can't be verified later either
    };

    const stamped = await mapLimit(entries, SYNC_WALK_CONCURRENCY, async (listed): Promise<SyncPlanEntry | null> => {
      const { relPath } = listed;
      let entry = listed;
      if (entry.remote && (isFtp || remoteLinks.has(relPath))) {
        const remote = await lookUp(entry.remote, () => session.stat(resolveRemoteInside(remoteRoot, relPath)));
        if (isFtp && remote.mtime !== 0 && !remote.isDir) {
          const local = localByPath.get(relPath);
          const [again] = computeSyncPlan(local ? [local] : [], [{ relPath, size: remote.size, mtime: remote.mtime }], {
            mode,
            deleteOrphans,
          });
          if (!again) return null; // nothing to do after all
          entry = again;
        } else if (isFtp && !remoteLinks.has(relPath) && (remote.isDir || remote.size !== entry.remote.size)) {
          // Changed since it was listed, with no time to go by: the check before running rejects the listed state.
          entry = { ...entry, remote: { ...entry.remote, mtime: 0 } };
        } else {
          entry = { ...entry, remote };
        }
      }
      if (entry.local && localByPath.get(relPath)?.symlink) {
        const local = await lookUp(entry.local, () => stampLocal(resolveLocalInside(localRoot, relPath)));
        entry = { ...entry, local };
      }
      return entry;
    });
    return stamped.filter((entry) => entry !== null);
  }

  /** Fetches both sides' full text for one plan entry, on demand, for the plan-preview's "view diff" option. */
  async diffEntry(request: SyncDiffRequest): Promise<SyncDiffResult> {
    const session = sessionManager.get(request.sessionId);
    const localPath = resolveLocalInside(request.localRoot, request.relPath);
    const remotePath = resolveRemoteInside(request.remoteRoot, request.relPath);
    const [localResult, remoteResult] = await Promise.all([
      (async () => {
        const before = await stampLocal(localPath);
        const buffer = await localFsService.readFile(localPath, PREVIEW_MAX_BYTES);
        const after = await stampLocal(localPath);
        if (before && after && (before.size !== after.size || before.mtime !== after.mtime)) {
          throw new Error("The local file changed while the preview was being read. Preview it again.");
        }
        const preview = toTextPreview(buffer);
        return { ...preview, stamp: after, ...(!preview.truncated && { version: contentVersion(buffer) }) };
      })(),
      (async () => {
        let before: TransferFileStamp | null = null;
        let after: TransferFileStamp | null = null;
        try {
          before = await session.stat(remotePath);
        } catch {
          /* unverified */
        }
        const buffer = await session.readFile(remotePath, PREVIEW_MAX_BYTES);
        try {
          after = await session.stat(remotePath);
        } catch {
          /* unverified */
        }
        if (before && after && (before.size !== after.size || before.mtime !== after.mtime)) {
          throw new Error("The remote file changed while the preview was being read. Preview it again.");
        }
        const preview = toTextPreview(buffer);
        return { ...preview, stamp: after, ...(!preview.truncated && { version: contentVersion(buffer) }) };
      })(),
    ]);
    return { local: localResult, remote: remoteResult };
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
    const skipped: SyncExecuteResult["skipped"] = [];
    const entries: SyncReviewedEntry[] = [];
    for (const entry of request.entries) {
      if (isSkippedConflict(entry)) skipped.push({ relPath: String(entry.relPath), reason: "chosen" });
      else entries.push(entry);
    }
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
        const relPath = typeof (raw as SyncPlanEntry)?.relPath === "string" ? (raw as SyncPlanEntry).relPath : "?";
        if (run.canceled) {
          skipped.push({ relPath, reason: "stopped" });
          return;
        }
        try {
          const entry = validatePlanEntry(raw);
          await this.executeEntry(session, request.localRoot, request.remoteRoot, entry, run, ensured);
        } catch (err) {
          if (err instanceof SyncCanceledError) {
            skipped.push({ relPath, reason: "stopped" });
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          logger.warn("sync-manager", "Sync entry failed", { relPath, message });
          failed.push({ relPath, message, ...(err instanceof StaleEntryError && { stale: true }) });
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
    const left = skipped.length > 0 ? `, ${skipped.length} skipped` : "";
    if (run.canceled) {
      const failures = failed.length > 0 ? `, ${failed.length} failed` : "";
      const message = `Sync canceled after ${completed} of ${total} item(s)${failures}${left}`;
      activityLog
        .record("sync-done", message)
        .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
    } else if (total > 0) {
      if (failed.length > 0) {
        const message = `Sync finished with ${failed.length} of ${total} item(s) failed${left}`;
        activityLog
          .record("sync-done", message)
          .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
        void notify("Sync finished with errors", message);
      } else {
        const message = `Sync completed: ${completed} item(s)${left}`;
        activityLog
          .record("sync-done", message)
          .catch((err) => logger.warn("sync-manager", "Failed to record activity log entry", err));
        void notify("Sync complete", message);
      }
    }

    return { completed, total, failed, skipped, ...(run.canceled ? { canceled: true } : {}) };
  }

  private async executeEntry(
    session: BaseSession,
    localRoot: string,
    remoteRoot: string,
    entry: SyncReviewedEntry,
    run: RunState,
    ensured: Map<string, Promise<void>>,
  ): Promise<void> {
    const localPath = resolveLocalInside(localRoot, entry.relPath);
    const remotePath = resolveRemoteInside(remoteRoot, entry.relPath);

    const action =
      entry.action !== "conflict"
        ? entry.action
        : entry.resolution === "local"
          ? "upload"
          : entry.resolution === "remote"
            ? "download"
            : "conflict";

    switch (action) {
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
        // The plan has none of these over FTP, but it comes back from the renderer.
        if (!listsEverything(session)) throw new Error(FTP_DELETE_MESSAGE);
        await this.checkBeforeDelete(session, localPath, remotePath, entry, run);
        await localFsService.delete(localPath, false);
        return;
      case "delete-remote":
        await this.checkBeforeDelete(session, localPath, remotePath, entry, run);
        await session.delete(remotePath, false);
        return;
      case "conflict":
        throw new Error("A conflict needs a choice before it can run");
    }
  }

  /** The file about to go must be the one that was reviewed, and still have no copy on the other side. */
  private async checkBeforeDelete(
    session: BaseSession,
    localPath: string,
    remotePath: string,
    entry: SyncPlanEntry,
    run: RunState,
  ): Promise<void> {
    const look = async (stat: () => Promise<TransferFileStamp | null>): Promise<FoundFile> => {
      try {
        return toFound(await stat());
      } catch (err) {
        if (isInterruption(err)) throw err;
        return { kind: "unknown" };
      }
    };
    const [local, remote] = await Promise.all([
      look(() => stampLocal(localPath)),
      look(() => session.stat(remotePath)),
    ]);
    if (run.canceled) throw new SyncCanceledError();
    // The doomed file is the "destination": the side where something would be lost.
    const deletesLocal = entry.action === "delete-local";
    const reviewed: ReviewedFiles = deletesLocal
      ? { source: entry.remote, destination: entry.local }
      : { source: entry.local, destination: entry.remote };
    try {
      assertReviewed(reviewed, deletesLocal ? remote : local, deletesLocal ? local : remote);
    } catch (err) {
      if (err instanceof TransferConflictError) throw new StaleEntryError(staleMessage(err.conflict.reason));
      if (err instanceof ReviewUnverifiedError) throw new StaleEntryError(UNVERIFIED_MESSAGE);
      throw err;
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
    const [source, destination] = direction === "upload" ? [entry.local, entry.remote] : [entry.remote, entry.local];
    const origin = originOf(session.info) ?? undefined;
    const { transferId, done } = transferManager.startTracked(
      direction,
      session.info.sessionId,
      localPath,
      remotePath,
      // Not kept across a restart: running the sync again compares both sides afresh.
      { silent: true, size: source?.size ?? entry.size, origin, persist: false, reviewed: { source, destination } },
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
      total: source?.size ?? entry.size,
      bytesPerSec: 0,
      origin,
    };
    emitToRenderer(IPC.transfer.queued, item);

    try {
      const result = await done;
      if (result.canceled && run.canceled) throw new SyncCanceledError();
      if (result.stale) throw new StaleEntryError(staleMessage(result.conflict));
      if (!result.ok) throw new Error(result.message ?? "Transfer failed");
    } finally {
      run.transferIds.delete(transferId);
    }
  }

  private async walkLocal(root: string): Promise<SyncFileEntry[]> {
    const results: SyncFileEntry[] = [];
    const limit = createLimiter(SYNC_WALK_CONCURRENCY);
    const realRoot = await fsp.realpath(root).catch(() => root);
    const isInsideRoot = (candidate: string) =>
      candidate === realRoot ||
      candidate.startsWith(realRoot.endsWith(nodePath.sep) ? realRoot : realRoot + nodePath.sep);
    const visit = async (relBase: string): Promise<void> => {
      const listing = await limit(() => localFsService.list(relBase ? resolveLocalInside(root, relBase) : root));
      const subdirs: string[] = [];
      for (const entry of listing.entries) {
        if (!isSafeEntryName(entry.name)) continue;
        const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
        // Don't recurse into symlinked directories — a self- or mutually-referential
        // symlink chain would otherwise recurse forever.
        if (entry.isDir && !entry.symlink) subdirs.push(relPath);
        else if (!entry.isDir) {
          if (entry.symlink) {
            const real = await fsp.realpath(entry.path).catch(() => null);
            if (!real || !isInsideRoot(real)) continue;
          }
          results.push({ relPath, size: entry.size, mtime: entry.mtime, symlink: entry.symlink });
          if (results.length > MAX_SYNC_FILES)
            throw new Error(
              `This folder has more than ${MAX_SYNC_FILES.toLocaleString("en-GB")} files; sync it in parts`,
            );
        }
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
        else if (!entry.isDir) {
          results.push({ relPath, size: entry.size, mtime: entry.mtime, symlink: entry.symlink });
          if (results.length > MAX_SYNC_FILES)
            throw new Error(
              `This folder has more than ${MAX_SYNC_FILES.toLocaleString("en-GB")} files; sync it in parts`,
            );
        }
      }
      await Promise.all(subdirs.map(visit));
    };
    await visit("");
    return results;
  }
}

export const syncManager = new SyncManager();
