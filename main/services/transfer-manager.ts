/**
 * Orchestrates uploads/downloads. Transfers wait in a FIFO queue per session
 * and run with bounded concurrency (3 per SFTP session; 1 per FTP session,
 * whose single transfer connection serialises them anyway — see
 * FtpSession). Each running transfer reports throttled progress (~10 Hz) and
 * is cancelable via an AbortController; a queued one is cancelled by simply
 * leaving the queue.
 *
 * Events: the renderer learns a transferId from transfer:upload/download (or
 * a transfer:queued event for transfers main starts itself), then gets
 * transfer:active when it leaves the queue, transfer:progress while it runs,
 * and exactly one transfer:done or transfer:error at the end.
 *
 * Recovery: a transfer that stops without finishing (failed, interrupted,
 * cancelled, or stopped by a conflict) is parked here so it can be retried,
 * on another session to the same server if need be. Parked and pending ones,
 * except cancelled, are journalled (transfer-journal.ts) and come back as
 * "paused" after a restart. A retry resumes only after checking a full-source
 * fingerprint and the bytes already staged for that transfer.
 *
 * Every attempt looks at the destination before copying and again right before
 * replacing it, and stops as a conflict if something appeared or changed there.
 * A retry never overwrites on trust. Each attempt notes what the source and
 * destination look like (transfer-checks.ts); the next one compares, at the
 * start and again right before replacing the destination, and stops as a
 * conflict if anything differs or can't be told.
 *
 * An upload's source is noted when it's queued and compared at the same two points, so a file edited while it waited
 * or was being sent isn't uploaded as the one that was picked. Persistent transfers also fingerprint the whole source
 * and check the staged result, so a changing download can fail even when the destination is empty.
 */
import { randomUUID } from "crypto";
import * as fsp from "fs/promises";
import * as path from "path";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { notify } from "./notification-service.js";
import { sessionManager } from "./session-manager.js";
import { TransferCanceledError, type BaseSession, type BeforeReplace } from "./sessions/base-session.js";
import type { TransferResumeContext } from "./sessions/transfer-resume.js";
import {
  ReviewUnverifiedError,
  TransferConflictError,
  assertReviewed,
  checkSource,
  destinationConflict,
  isInterruption,
  stampLocal,
  stampOf,
  toFound,
  type FoundFile,
  type ReviewedFiles,
  type TransferExpectation,
} from "./transfer-checks.js";
import { TransferJournal, type StoredTransfer } from "./transfer-journal.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import { keepBothName } from "../../renderer/shared/keep-both.js";
import { originAddress, originOf, sameServer } from "../../renderer/shared/transfer-origin.js";
import type {
  ActivityLogEventType,
  TransferActiveEvent,
  TransferConflictReason,
  TransferDirection,
  TransferDoneEvent,
  TransferErrorEvent,
  TransferFileStamp,
  TransferItem,
  TransferOrigin,
  TransferProgressEvent,
  TransferRemovedEvent,
  TransferResolution,
  TransferRetryConflict,
  TransferRetryResult,
} from "@shared/ipc-contract";

const PROGRESS_INTERVAL_MS = 100;
export const DEFAULT_CONCURRENCY = 3;
export const FTP_CONCURRENCY = 1;
export const CANCELED_MESSAGE = "Transfer canceled";
export const DISCONNECTED_MESSAGE = "Interrupted: the connection closed.";
export const QUIT_MESSAGE = "Interrupted when Nexus quit.";
export const RESTORED_MESSAGE = "Not finished when Nexus last closed.";
/** Cancelled transfers kept for a retry; the oldest go first. */
const MAX_CANCELED = 2_000;

export interface TransferResult {
  ok: boolean;
  message?: string;
  canceled?: boolean;
  /** Interrupted; it can be retried. */
  paused?: boolean;
  /** Stopped because a side wasn't, or couldn't be shown to be, as expected. */
  stale?: boolean;
  /** Why, when it ended as a conflict. */
  conflict?: TransferConflictReason;
}

export interface StartOptions {
  /** Skips this transfer's own activity-log entry and notification. */
  silent?: boolean;
  /** Bytes to copy, when already known. */
  size?: number;
  groupId?: string;
  groupName?: string;
  /** The server, as the batch that queues this saw it; otherwise looked up from the session, which may be gone by now. */
  origin?: TransferOrigin;
  /** The destination as the user last saw it (null: nothing there); omit when it wasn't checked. */
  expectedDestination?: TransferFileStamp | null;
  /** An upload's source as it was when picked; looked up when omitted. */
  expectedSource?: TransferFileStamp;
  /** Both sides as the user approved them (sync). Copies only if neither has changed; replaces `expectedDestination`. */
  reviewed?: ReviewedFiles;
  /** False keeps it out of the journal, so it isn't restored after a restart. */
  persist?: boolean;
  /** Refuse any destination that wasn't explicitly verified, including on a first attempt. */
  strict?: boolean;
}

/** Aggregate over every queued and running transfer (Dock badge / progress bar). */
export interface TransferSummary {
  /** queued + active */
  count: number;
  active: number;
  queued: number;
  /** 0..1 across transfers whose size is known */
  progress: number;
}

export interface TransferManagerDeps {
  getSession(sessionId: string): BaseSession;
  emit(channel: string, payload: unknown): void;
  recordActivity(type: ActivityLogEventType, message: string, detail?: string): Promise<void>;
  notify(title: string, body: string): void;
  /** Defers queue pumping so the renderer has the transferId (invoke reply) before transfer:active arrives. */
  defer(fn: () => void): void;
  stampLocal(filePath: string): Promise<TransferFileStamp | null>;
  journal: Pick<TransferJournal, "load" | "schedule" | "flush">;
}

const defaultDeps = (): TransferManagerDeps => ({
  getSession: (sessionId) => sessionManager.get(sessionId),
  emit: emitToRenderer,
  recordActivity: (type, message, detail) => activityLog.record(type, message, detail),
  notify: (title, body) => void notify(title, body),
  defer: (fn) => setImmediate(fn),
  stampLocal,
  journal: new TransferJournal(),
});

type JobStatus = Exclude<TransferItem["status"], "done">;

interface Job {
  id: string;
  /** Order of arrival, kept across retries. */
  seq: number;
  direction: TransferDirection;
  sessionId: string;
  localPath: string;
  remotePath: string;
  silent: boolean;
  persist: boolean;
  groupId?: string;
  groupName?: string;
  origin?: TransferOrigin;
  controller: AbortController;
  /** Why `controller` was aborted: a cancel, or an interruption to pause for (with what to tell the user). */
  pauseMessage: string | null;
  status: JobStatus;
  transferred: number;
  total: number;
  message?: string;
  conflict?: TransferRetryConflict;
  /** The source and destination as last seen or agreed to. */
  expected: TransferExpectation;
  /** Settles once an upload's source has been noted in `expected`. */
  sourceNoted: Promise<void>;
  /** Set once it has been attempted, or restored: from then on nothing is replaced without a matching check. */
  strict: boolean;
  /** The user accepted a destination that can't be checked, for the next attempt only. */
  unverifiedOk: boolean;
  /** What the user approved, for the first attempt only: a retry follows the ordinary rules. */
  reviewed: ReviewedFiles | null;
  resumeFingerprint?: string;
  resumeToken?: string;
  resumeStagedPath?: string;
  resolve: (result: TransferResult) => void;
}

/** Settles with `work`, or rejects as cancelled as soon as `signal` aborts (a stat on a dead connection can hang). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new TransferCanceledError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export class TransferManager {
  /** Queued and running. */
  private jobs = new Map<string, Job>();
  /** Stopped without finishing. */
  private parked = new Map<string, Job>();
  /** Parked transfers the user cancelled, oldest first. */
  private canceled = new Set<string>();
  private nextSeq = 1;
  private restoring: Promise<void> | null = null;
  private queues = new Map<string, Job[]>();
  private running = new Map<string, number>();
  private listeners = new Set<(summary: TransferSummary) => void>();

  constructor(
    private readonly deps: TransferManagerDeps = defaultDeps(),
    private readonly concurrency: { default: number; ftp: number } = {
      default: DEFAULT_CONCURRENCY,
      ftp: FTP_CONCURRENCY,
    },
  ) {}

  start(
    direction: TransferDirection,
    sessionId: string,
    localPath: string,
    remotePath: string,
    options: StartOptions = {},
  ): string {
    // Fire-and-forget; progress and completion flow through events.
    const { transferId } = this.startTracked(direction, sessionId, localPath, remotePath, options);
    const job = this.jobs.get(transferId);
    // Every window lists it, not just the one that asked. Batch callers announce their own.
    if (job) this.deps.emit(IPC.transfer.queued, this.toItem(job));
    return transferId;
  }

  /**
   * Like `start`, but also hands back a promise that resolves once the
   * transfer finishes (success, failure or cancel; it never rejects) — used by
   * callers that queue several transfers as a batch (directory sync, folder
   * transfers) and need to know when each one is done, while still sharing the
   * same queueing/progress/cancel machinery and events as a manual transfer.
   * Batch callers pass `silent` and log/notify once for the whole batch.
   */
  startTracked(
    direction: TransferDirection,
    sessionId: string,
    localPath: string,
    remotePath: string,
    options: StartOptions = {},
  ): { transferId: string; done: Promise<TransferResult> } {
    const transferId = randomUUID();
    let resolve!: (result: TransferResult) => void;
    const done = new Promise<TransferResult>((r) => (resolve = r));
    const job: Job = {
      id: transferId,
      seq: this.nextSeq++,
      direction,
      sessionId,
      localPath,
      remotePath,
      silent: options.silent ?? false,
      persist: options.persist ?? true,
      groupId: options.groupId,
      groupName: options.groupName,
      origin: options.origin ?? this.originFor(sessionId),
      controller: new AbortController(),
      pauseMessage: null,
      status: "queued",
      transferred: 0,
      total: options.size ?? 0,
      expected: options.reviewed
        ? { ...options.reviewed }
        : { source: options.expectedSource, destination: options.expectedDestination },
      sourceNoted: Promise.resolve(),
      strict: options.strict ?? options.reviewed !== undefined,
      unverifiedOk: false,
      reviewed: options.reviewed ?? null,
      resumeFingerprint: undefined,
      resumeToken: undefined,
      resolve,
    };
    if (direction === "upload" && !job.expected.source && !options.reviewed) job.sourceNoted = this.noteSource(job);
    this.enqueue(job);
    return { transferId, done };
  }

  private async noteSource(job: Job): Promise<void> {
    const stamp = await this.deps.stampLocal(job.localPath).catch(() => null);
    if (stamp) job.expected.source ??= stamp; // otherwise the attempt itself reports what's wrong
  }

  private enqueue(job: Job): void {
    const { sessionId } = job;
    this.jobs.set(job.id, job);
    const queue = this.queues.get(sessionId) ?? [];
    queue.push(job);
    this.queues.set(sessionId, queue);
    this.save(true);
    this.changed();
    this.deps.defer(() => this.pump(sessionId));
  }

  private originFor(sessionId: string): TransferOrigin | undefined {
    try {
      return originOf(this.deps.getSession(sessionId).info) ?? undefined;
    } catch {
      return undefined; // vanished session: the job itself will report it
    }
  }

  private toItem(job: Job): TransferItem {
    return {
      transferId: job.id,
      sessionId: job.sessionId,
      direction: job.direction,
      name: path.basename(job.direction === "upload" ? job.remotePath : job.localPath),
      localPath: job.localPath,
      remotePath: job.remotePath,
      status: job.status,
      transferred: job.transferred,
      total: job.total,
      bytesPerSec: 0,
      error: job.message,
      groupId: job.groupId,
      groupName: job.groupName,
      origin: job.origin,
      conflict: job.conflict,
    };
  }

  // ── Restore, list, retry, dismiss ─────────────────────────────────────────

  /** Brings back the last run's unfinished transfers, paused. Reads the journal once, however often it's called. */
  restore(): Promise<void> {
    this.restoring ??= this.deps.journal
      .load()
      .then((stored) => {
        for (const entry of stored) this.adopt(entry);
        if (stored.length > 0)
          logger.info("transfer-manager", "Restored unfinished transfers", { count: stored.length });
      })
      .catch((err) => logger.error("transfer-manager", "Couldn't restore unfinished transfers", err));
    return this.restoring;
  }

  private adopt(entry: StoredTransfer): void {
    if (this.jobs.has(entry.id) || this.parked.has(entry.id)) return;
    this.parked.set(entry.id, {
      id: entry.id,
      seq: this.nextSeq++,
      direction: entry.direction,
      sessionId: entry.sessionId,
      localPath: entry.localPath,
      remotePath: entry.remotePath,
      silent: false,
      persist: true,
      groupId: entry.groupId,
      groupName: entry.groupName,
      origin: entry.origin,
      controller: new AbortController(),
      pauseMessage: null,
      status: "paused",
      transferred: 0,
      total: entry.size,
      message: entry.message ?? RESTORED_MESSAGE,
      expected: entry.expected,
      resumeFingerprint: entry.resumeFingerprint,
      resumeToken: entry.resumeToken,
      resumeStagedPath: entry.resumeStagedPath,
      sourceNoted: Promise.resolve(),
      strict: true,
      unverifiedOk: false,
      reviewed: null,
      resolve: () => undefined,
    });
  }

  private save(soon: boolean): void {
    // Not before the last run's entries are in, or they'd be overwritten.
    void this.restore().then(() => this.deps.journal.schedule(() => this.unfinished(), soon));
  }

  private everyJob(): Job[] {
    return [...this.parked.values(), ...this.jobs.values()].sort((a, b) => a.seq - b.seq);
  }

  private unfinished(): StoredTransfer[] {
    return this.everyJob()
      .filter((job) => {
        const canceling = job.controller.signal.aborted && job.pauseMessage === null && this.jobs.has(job.id);
        return job.persist && job.status !== "canceled" && !canceling;
      })
      .map((job) => ({
        id: job.id,
        sessionId: job.sessionId,
        direction: job.direction,
        localPath: job.localPath,
        remotePath: job.remotePath,
        size: job.total,
        groupId: job.groupId,
        groupName: job.groupName,
        origin: job.origin,
        expected: job.expected,
        resumeFingerprint: job.resumeFingerprint,
        resumeToken: job.resumeToken,
        resumeStagedPath: job.resumeStagedPath,
        message: job.message ?? job.pauseMessage ?? undefined,
      }));
  }

  async list(): Promise<TransferItem[]> {
    await this.restore();
    return this.everyJob().map((job) => this.toItem(job));
  }

  /** Queues parked transfers again on `sessionId`, which must go to the server they came from. */
  async retry(
    transferIds: readonly string[],
    sessionId: string,
    resolution?: TransferResolution,
  ): Promise<TransferRetryResult> {
    await this.restore();
    const session = this.deps.getSession(sessionId);
    const origin = originOf(session.info);
    const failed: TransferRetryResult["failed"] = [];
    const takenNames = new Map<string, Set<string>>();
    for (const transferId of transferIds) {
      if (this.jobs.has(transferId)) continue; // a second click: it's already on its way
      const job = this.parked.get(transferId);
      try {
        if (!job) throw new Error("This transfer is no longer in the list. Start it again.");
        this.checkServer(job, sessionId, origin);
        if (resolution === "keepBoth" && job.conflict && job.resumeToken) {
          throw new Error(
            "This transfer may have a retained partial. Leave it listed and start a separate transfer for the other name.",
          );
        }
        const renamed =
          resolution === "keepBoth" && job.conflict ? await this.freeTarget(job, session, takenNames) : null;
        if (this.parked.get(transferId) !== job) continue; // retried or dismissed meanwhile
        this.requeue(job, sessionId, origin, resolution, renamed);
      } catch (err) {
        failed.push({ transferId, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { failed };
  }

  private checkServer(job: Job, sessionId: string, origin: TransferOrigin | null): void {
    if (!job.origin) {
      if (job.sessionId !== sessionId) throw new Error("It isn't known which server this was for. Start it again.");
      return;
    }
    if (!origin || !sameServer(job.origin, origin)) {
      const now = origin ? originAddress(origin) : "a connection without files";
      throw new Error(`This transfer was for ${originAddress(job.origin)}, but the session goes to ${now}.`);
    }
  }

  private requeue(
    job: Job,
    sessionId: string,
    origin: TransferOrigin | null,
    resolution: TransferResolution | undefined,
    renamed: string | null,
  ): void {
    const { conflict } = job;
    if (conflict && resolution) {
      if (conflict.reason === "source-changed") {
        job.resumeFingerprint = undefined;
      }
      // The answer covers the files as they were reported, nothing newer.
      if (conflict.source) job.expected.source = conflict.source;
      if (renamed !== null) {
        if (job.direction === "upload") job.remotePath = renamed;
        else job.localPath = renamed;
        job.expected.destination = null;
      } else {
        const unverified = conflict.reason === "destination-unverified";
        job.expected.destination = conflict.destination ?? (unverified ? undefined : null);
        job.unverifiedOk = unverified || conflict.destination?.mtime === 0;
      }
    }
    this.unpark(job.id);
    job.sessionId = sessionId;
    job.origin = origin ?? job.origin;
    job.controller = new AbortController();
    job.pauseMessage = null;
    job.status = "queued";
    job.transferred = 0;
    job.message = undefined;
    job.conflict = undefined;
    job.strict = true;
    job.resolve = () => undefined;
    this.enqueue(job);
    this.deps.emit(IPC.transfer.updated, this.toItem(job));
  }

  /** A "name (2).ext" beside the destination that neither exists nor is another transfer's target. */
  private async freeTarget(job: Job, session: BaseSession, takenNames: Map<string, Set<string>>): Promise<string> {
    const upload = job.direction === "upload";
    const paths = upload ? path.posix : path;
    const target = upload ? job.remotePath : job.localPath;
    const dir = paths.dirname(target);
    let taken = takenNames.get(dir);
    if (!taken) {
      taken = new Set(upload ? (await session.list(dir)).entries.map((e) => e.name) : await fsp.readdir(dir));
      for (const other of this.everyJob()) {
        const theirs = other.direction === "upload" ? other.remotePath : other.localPath;
        if (other.direction === job.direction && paths.dirname(theirs) === dir) taken.add(paths.basename(theirs));
      }
      takenNames.set(dir, taken);
    }
    const name = keepBothName(paths.basename(target), taken);
    taken.add(name);
    return paths.join(dir, name);
  }

  /** Forgets parked transfers; queued and running ones have to be cancelled first. */
  async dismiss(transferIds: readonly string[]): Promise<void> {
    await this.restore();
    const removed = transferIds.filter((id) => this.unpark(id));
    if (removed.length === 0) return;
    this.save(true);
    this.deps.emit(IPC.transfer.removed, { transferIds: removed } satisfies TransferRemovedEvent);
  }

  // ── Queue ─────────────────────────────────────────────────────────────────

  /** Aggregate progress across every queued/in-flight transfer, for the Dock badge/progress bar. */
  getActiveSummary(): TransferSummary {
    let active = 0;
    let transferred = 0;
    let total = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "active") active++;
      transferred += job.transferred;
      total += job.total;
    }
    const count = this.jobs.size;
    return { count, active, queued: count - active, progress: total > 0 ? transferred / total : 0 };
  }

  /** Calls `listener` with a fresh summary whenever a transfer is queued, starts, progresses (≤10 Hz each) or ends. */
  onChange(listener: (summary: TransferSummary) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    if (this.listeners.size === 0) return;
    const summary = this.getActiveSummary();
    for (const listener of this.listeners) {
      try {
        listener(summary);
      } catch (err) {
        logger.warn("transfer-manager", "Change listener threw", err);
      }
    }
  }

  private concurrencyFor(sessionId: string): number {
    try {
      const protocol = this.deps.getSession(sessionId).info.protocol;
      return protocol === "ftp" || protocol === "ftps" ? this.concurrency.ftp : this.concurrency.default;
    } catch {
      return this.concurrency.default; // vanished session: the job itself will report it
    }
  }

  private pump(sessionId: string): void {
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    const limit = this.concurrencyFor(sessionId);
    while (queue.length > 0 && (this.running.get(sessionId) ?? 0) < limit) {
      const job = queue.shift()!;
      this.running.set(sessionId, (this.running.get(sessionId) ?? 0) + 1);
      void this.run(job).finally(() => {
        const left = (this.running.get(sessionId) ?? 1) - 1;
        if (left > 0) this.running.set(sessionId, left);
        else this.running.delete(sessionId);
        this.pump(sessionId);
      });
    }
    if (queue.length === 0) this.queues.delete(sessionId);
  }

  private async run(job: Job): Promise<void> {
    const { id: transferId, direction, localPath, remotePath, silent } = job;
    const signal = job.controller.signal;
    job.status = "active";
    this.deps.emit(IPC.transfer.active, { transferId } satisfies TransferActiveEvent);
    this.changed();

    let lastEmit = 0;
    let lastBytes = 0;
    let lastTime = Date.now();
    const onProgress = (transferred: number, reportedTotal: number) => {
      const total = reportedTotal || job.total; // an FTP server without SIZE reports 0
      job.transferred = transferred;
      job.total = total;
      const now = Date.now();
      if (now - lastEmit < PROGRESS_INTERVAL_MS) return;
      const elapsed = (now - lastTime) / 1000;
      const bytesPerSec = elapsed > 0 ? Math.max(0, (transferred - lastBytes) / elapsed) : 0;
      lastEmit = now;
      lastBytes = transferred;
      lastTime = now;
      this.deps.emit(IPC.transfer.progress, {
        transferId,
        transferred,
        total,
        bytesPerSec,
      } satisfies TransferProgressEvent);
      this.changed();
    };

    const name = path.basename(direction === "upload" ? localPath : remotePath);
    try {
      if (signal.aborted) throw new TransferCanceledError();
      // Inside the try: a session that vanished while this waited becomes a transfer:error, not an unhandled rejection.
      const session = this.deps.getSession(job.sessionId);
      const { beforeReplace, source, destination } = await this.prepare(job, session);
      const resume: TransferResumeContext | undefined = job.persist
        ? {
            transferId: job.id,
            fingerprint: job.resumeFingerprint,
            token: job.resumeToken,
            stagedPath: job.resumeStagedPath,
            sourceStamp: source,
            destinationStamp: destination,
            save: async (fingerprint, token, stagedPath) => {
              await this.restore();
              job.resumeFingerprint = fingerprint;
              job.resumeToken = token;
              job.resumeStagedPath = stagedPath;
              this.deps.journal.schedule(() => this.unfinished(), true);
              await this.deps.journal.flush();
            },
          }
        : undefined;
      if (direction === "upload") {
        await session.upload(localPath, remotePath, onProgress, signal, beforeReplace, resume);
      } else {
        await session.download(remotePath, localPath, onProgress, signal, beforeReplace, resume);
      }
    } catch (err) {
      this.stopped(job, err, name);
      return;
    }
    this.jobs.delete(transferId);
    this.deps.emit(IPC.transfer.done, { transferId } satisfies TransferDoneEvent);
    if (!silent) {
      const verb = direction === "upload" ? "Uploaded" : "Downloaded";
      this.deps
        .recordActivity("transfer-done", `${verb} ${name}`)
        .catch((err) => logger.warn("transfer-manager", "Failed to record activity log entry", err));
      this.deps.notify("Transfer complete", `${verb} ${name}`);
    }
    this.save(false);
    this.changed();
    job.resolve({ ok: true });
  }

  /** An attempt that ended without finishing: works out why, tells whoever should know, and parks it. */
  private stopped(job: Job, err: unknown, name: string): void {
    const { aborted } = job.controller.signal;
    if (aborted && job.pauseMessage !== null) return this.park(job, "paused", job.pauseMessage);
    if (aborted || err instanceof TransferCanceledError) return this.park(job, "canceled", CANCELED_MESSAGE);
    const message = err instanceof Error ? err.message : "Transfer failed";
    if (err instanceof TransferConflictError) {
      job.conflict = err.conflict;
      if (!job.silent) this.deps.notify("Transfer needs a decision", `${name}: ${message}`);
      return this.park(job, "conflict", message);
    }
    // A dead session's own message says so already, and nothing was interrupted.
    const interrupted = isInterruption(err) && this.originFor(job.sessionId) !== undefined;
    if (!job.silent) {
      this.deps
        .recordActivity("transfer-error", `Failed to transfer ${name}`, message)
        .catch((err2) => logger.warn("transfer-manager", "Failed to record activity log entry", err2));
      this.deps.notify(interrupted ? "Transfer interrupted" : "Transfer failed", `${name}: ${message}`);
    }
    if (interrupted) this.park(job, "paused", DISCONNECTED_MESSAGE);
    else this.park(job, "error", message, err instanceof ReviewUnverifiedError);
  }

  private park(
    job: Job,
    status: "error" | "canceled" | "paused" | "conflict",
    message: string,
    stale = status === "conflict",
  ): void {
    logger.warn("transfer-manager", "Transfer stopped", { transferId: job.id, status, message });
    this.jobs.delete(job.id);
    job.status = status;
    job.message = message;
    this.parked.set(job.id, job);
    if (status === "canceled") {
      this.canceled.add(job.id);
      if (this.canceled.size > MAX_CANCELED) this.unpark(this.canceled.values().next().value as string);
    }
    this.deps.emit(IPC.transfer.error, {
      transferId: job.id,
      message,
      status: status === "error" ? undefined : status,
      conflict: job.conflict,
    } satisfies TransferErrorEvent);
    this.save(true);
    this.changed();
    job.resolve({
      ok: false,
      message,
      canceled: status === "canceled",
      ...(status === "paused" && { paused: true }),
      ...(stale && { stale: true, conflict: job.conflict?.reason }),
    });
  }

  private unpark(transferId: string): boolean {
    this.canceled.delete(transferId);
    return this.parked.delete(transferId);
  }

  /**
   * Looks at both ends before copying: stops on a conflict, otherwise notes what's there for the next attempt.
   * Returns the check to repeat right before the destination is replaced, since the copy itself can take hours.
   */
  private async prepare(
    job: Job,
    session: BaseSession,
  ): Promise<{
    beforeReplace: BeforeReplace;
    source: TransferFileStamp | null;
    destination: TransferFileStamp | null;
  }> {
    const { signal } = job.controller;
    await untilAborted(job.sourceNoted, signal);
    const { strict, expected } = job;
    const unverifiedOk = job.unverifiedOk;
    job.unverifiedOk = false;
    const { reviewed } = job;
    job.reviewed = null;
    const look = async (stat: () => Promise<TransferFileStamp | null>): Promise<FoundFile> => {
      try {
        return toFound(await stat());
      } catch (err) {
        if (isInterruption(err)) throw err; // nothing to ask about: the connection went away
        return { kind: "unknown" };
      }
    };
    const lookLocal = () => look(() => this.deps.stampLocal(job.localPath));
    const lookRemote = () => look(async () => session.stat(job.remotePath));
    const upload = job.direction === "upload";
    const lookDestination = upload ? lookRemote : lookLocal;
    const lookSource = upload ? lookLocal : lookRemote;

    const [source, destination] = await untilAborted(Promise.all([lookSource(), lookDestination()]), signal);
    if (reviewed) assertReviewed(reviewed, source, destination);
    if (strict && source.kind === "absent") {
      throw new Error(`The source no longer exists: ${upload ? job.localPath : job.remotePath}`);
    }
    if (strict && !upload && (await this.deps.stampLocal(path.dirname(job.localPath))) === null) {
      throw new Error(`The destination folder no longer exists: ${path.dirname(job.localPath)}`);
    }
    const sourceState = checkSource(expected.source, source);
    const reason =
      destinationConflict(expected.destination, destination, strict, unverifiedOk) ??
      (sourceState === "changed" ? "source-changed" : null);
    if (reason) {
      throw new TransferConflictError({ reason, source: stampOf(source), destination: stampOf(destination) });
    }
    if (sourceState === "unverified") throw new ReviewUnverifiedError();

    const agreed = destination.kind === "unknown" ? undefined : stampOf(destination);
    job.expected = { source: stampOf(source) ?? expected.source, destination: agreed };
    // From here a retry has something to compare with, and the destination may no longer be as the user left it.
    job.strict = true;
    if (source.kind === "present" && job.total === 0) job.total = source.stamp.size;
    this.save(true);
    const beforeReplace: BeforeReplace = async () => {
      if (reviewed) {
        // The source too: it may have changed while it was being copied.
        const [from, to] = await untilAborted(Promise.all([lookSource(), lookDestination()]), signal);
        assertReviewed(reviewed, from, to);
        return to.kind === "absent" ? "absent" : undefined;
      }
      // A finished download into an empty place needs nothing more from the server.
      const checksSource = upload || (await untilAborted(lookDestination(), signal)).kind !== "absent";
      const from = checksSource ? await untilAborted(lookSource(), signal) : source;
      // Last, so as little as possible can happen between this look and the replace.
      const now = await untilAborted(lookDestination(), signal);
      const fromState = checkSource(stampOf(source), from);
      const changed =
        destinationConflict(agreed, now, strict, unverifiedOk) ?? (fromState === "changed" ? "source-changed" : null);
      if (changed) {
        throw new TransferConflictError({ reason: changed, source: stampOf(from), destination: stampOf(now) });
      }
      if (fromState === "unverified") throw new ReviewUnverifiedError();
      // With nothing to replace, the finished copy is worth keeping: it may be the only one left.
      if (from.kind === "absent" && source.kind === "present" && now.kind !== "absent") {
        throw new Error(`The source no longer exists: ${upload ? job.localPath : job.remotePath}`);
      }
      return now.kind === "absent" ? "absent" : undefined;
    };
    return { beforeReplace, source: stampOf(source), destination: stampOf(destination) };
  }

  /** Cancels a queued transfer (it never starts) or aborts a running one. Unknown ids are ignored. */
  cancel(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (job.status === "active") {
      job.controller.abort();
      return;
    }
    const queue = this.queues.get(job.sessionId);
    if (queue) {
      const index = queue.indexOf(job);
      if (index !== -1) queue.splice(index, 1);
      if (queue.length === 0) this.queues.delete(job.sessionId);
    }
    job.controller.abort();
    this.park(job, "canceled", CANCELED_MESSAGE);
  }

  /** Stops a session's transfers without giving up on them: its connection is closing. */
  pauseForSession(sessionId: string): void {
    this.pause([sessionId], DISCONNECTED_MESSAGE);
  }

  /** Stops everything for quitting. Follow with flush(), so the next launch can offer it again. */
  pauseAll(): void {
    this.pause(
      [...this.jobs.values()].map((job) => job.sessionId),
      QUIT_MESSAGE,
    );
  }

  private pause(sessionIds: string[], message: string): void {
    const sessions = new Set(sessionIds);
    // Empty the queues first, so nothing starts in a slot an aborted transfer frees.
    for (const sessionId of sessions) this.queues.delete(sessionId);
    for (const job of [...this.jobs.values()]) {
      if (!sessions.has(job.sessionId)) continue;
      if (job.status !== "active") {
        this.park(job, "paused", message);
      } else if (!job.controller.signal.aborted) {
        job.pauseMessage = message;
        job.controller.abort();
      }
    }
  }

  /** Writes the journal now. */
  async flush(): Promise<void> {
    await this.restore();
    this.deps.journal.schedule(() => this.unfinished(), true);
    await this.deps.journal.flush();
  }
}

export const transferManager = new TransferManager();
