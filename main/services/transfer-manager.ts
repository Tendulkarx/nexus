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
 */
import { randomUUID } from "crypto";
import * as path from "path";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { notify } from "./notification-service.js";
import { sessionManager } from "./session-manager.js";
import { TransferCanceledError, type BaseSession } from "./sessions/base-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  ActivityLogEventType,
  TransferActiveEvent,
  TransferDirection,
  TransferDoneEvent,
  TransferErrorEvent,
  TransferProgressEvent,
} from "@shared/ipc-contract";

const PROGRESS_INTERVAL_MS = 100;
export const DEFAULT_CONCURRENCY = 3;
export const FTP_CONCURRENCY = 1;
export const CANCELED_MESSAGE = "Transfer canceled";

export interface TransferResult {
  ok: boolean;
  message?: string;
  canceled?: boolean;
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
}

const defaultDeps: TransferManagerDeps = {
  getSession: (sessionId) => sessionManager.get(sessionId),
  emit: emitToRenderer,
  recordActivity: (type, message, detail) => activityLog.record(type, message, detail),
  notify: (title, body) => void notify(title, body),
  defer: (fn) => setImmediate(fn),
};

interface Job {
  id: string;
  direction: TransferDirection;
  sessionId: string;
  localPath: string;
  remotePath: string;
  silent: boolean;
  controller: AbortController;
  status: "queued" | "active";
  transferred: number;
  total: number;
  resolve: (result: TransferResult) => void;
}

export class TransferManager {
  private jobs = new Map<string, Job>();
  private queues = new Map<string, Job[]>();
  private running = new Map<string, number>();
  private listeners = new Set<(summary: TransferSummary) => void>();

  constructor(
    private readonly deps: TransferManagerDeps = defaultDeps,
    private readonly concurrency: { default: number; ftp: number } = {
      default: DEFAULT_CONCURRENCY,
      ftp: FTP_CONCURRENCY,
    },
  ) {}

  start(direction: TransferDirection, sessionId: string, localPath: string, remotePath: string): string {
    // Fire-and-forget; progress and completion flow through events.
    return this.startTracked(direction, sessionId, localPath, remotePath).transferId;
  }

  /**
   * Like `start`, but also hands back a promise that resolves once the
   * transfer finishes (success, failure or cancel; it never rejects) — used by
   * callers that queue several transfers as a batch (directory sync, folder
   * transfers) and need to know when each one is done, while still sharing the
   * same queueing/progress/cancel machinery and events as a manual transfer.
   *
   * `silent: true` skips this transfer's own activity-log entry and native
   * notification — batch callers log/notify once for the whole batch instead.
   */
  startTracked(
    direction: TransferDirection,
    sessionId: string,
    localPath: string,
    remotePath: string,
    options: { silent?: boolean } = {},
  ): { transferId: string; done: Promise<TransferResult> } {
    const transferId = randomUUID();
    let resolve!: (result: TransferResult) => void;
    const done = new Promise<TransferResult>((r) => (resolve = r));
    const job: Job = {
      id: transferId,
      direction,
      sessionId,
      localPath,
      remotePath,
      silent: options.silent ?? false,
      controller: new AbortController(),
      status: "queued",
      transferred: 0,
      total: 0,
      resolve,
    };
    this.jobs.set(transferId, job);
    const queue = this.queues.get(sessionId) ?? [];
    queue.push(job);
    this.queues.set(sessionId, queue);
    this.changed();
    this.deps.defer(() => this.pump(sessionId));
    return { transferId, done };
  }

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
    const onProgress = (transferred: number, total: number) => {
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
    let result: TransferResult;
    try {
      if (signal.aborted) throw new TransferCanceledError();
      // Inside the try: a session that vanished while this waited becomes a transfer:error, not an unhandled rejection.
      const session = this.deps.getSession(job.sessionId);
      if (direction === "upload") {
        await session.upload(localPath, remotePath, onProgress, signal);
      } else {
        await session.download(remotePath, localPath, onProgress, signal);
      }
      this.deps.emit(IPC.transfer.done, { transferId } satisfies TransferDoneEvent);
      if (!silent) {
        const verb = direction === "upload" ? "Uploaded" : "Downloaded";
        this.deps
          .recordActivity("transfer-done", `${verb} ${name}`)
          .catch((err) => logger.warn("transfer-manager", "Failed to record activity log entry", err));
        this.deps.notify("Transfer complete", `${verb} ${name}`);
      }
      result = { ok: true };
    } catch (err) {
      const canceled = err instanceof TransferCanceledError || signal.aborted;
      const message = canceled ? CANCELED_MESSAGE : err instanceof Error ? err.message : "Transfer failed";
      logger.warn("transfer-manager", "Transfer ended with error", { transferId, message });
      this.deps.emit(IPC.transfer.error, { transferId, message } satisfies TransferErrorEvent);
      // A user-initiated cancel isn't a failure worth logging/notifying about.
      if (!silent && !canceled) {
        this.deps
          .recordActivity("transfer-error", `Failed to transfer ${name}`, message)
          .catch((err2) => logger.warn("transfer-manager", "Failed to record activity log entry", err2));
        this.deps.notify("Transfer failed", `${name}: ${message}`);
      }
      result = { ok: false, message, canceled };
    }
    this.jobs.delete(transferId);
    this.changed();
    job.resolve(result);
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
    this.jobs.delete(transferId);
    this.deps.emit(IPC.transfer.error, { transferId, message: CANCELED_MESSAGE } satisfies TransferErrorEvent);
    this.changed();
    job.resolve({ ok: false, message: CANCELED_MESSAGE, canceled: true });
  }

  cancelForSession(sessionId: string): void {
    for (const job of [...this.jobs.values()]) if (job.sessionId === sessionId) this.cancel(job.id);
  }

  cancelAll(): void {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }
}

export const transferManager = new TransferManager();
