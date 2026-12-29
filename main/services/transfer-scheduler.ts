/**
 * Persisted, one-time transfers. A run starts only while Nexus is open; an
 * overdue schedule found at launch is marked missed rather than replayed.
 */
import { randomUUID } from "crypto";
import * as fsp from "fs/promises";
import * as path from "path";

import { logger } from "../logger.js";

import { connectionStore } from "./connection-store.js";
import { DataStore } from "./data-store.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { sessionManager } from "./session-manager.js";
import { sessionOwnership } from "./session-ownership.js";
import { signInFactoryFor } from "./sign-in.js";
import { transferManager, type TransferResult } from "./transfer-manager.js";
import type { BaseSession } from "./sessions/base-session.js";
import { stampLocal } from "./transfer-checks.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import { originOf, sameServer } from "../../renderer/shared/transfer-origin.js";
import type {
  ConnectionProfile,
  TransferDirection,
  TransferFileStamp,
  TransferItem,
  TransferOrigin,
  TransferSchedule,
  TransferScheduleCreateRequest,
  TransferScheduleStatus,
} from "@shared/ipc-contract";

const EMPTY_FILE: TransferScheduleFile = { version: 1, schedules: [] };
const MAX_TIMEOUT_MS = 2_147_000_000;
const MAX_STATUS_MESSAGE = 500;
const FILE_PROTOCOLS = new Set(["ssh", "sftp", "ftp", "ftps"]);

interface TransferScheduleFile {
  version: 1;
  schedules: TransferSchedule[];
}

function readOrigin(value: unknown): TransferOrigin | null {
  if (!value || typeof value !== "object") return null;
  const origin = value as Record<string, unknown>;
  if (
    typeof origin.name !== "string" ||
    typeof origin.host !== "string" ||
    !origin.host ||
    typeof origin.username !== "string" ||
    (origin.profileId !== null && typeof origin.profileId !== "string") ||
    (origin.port !== null && (typeof origin.port !== "number" || !Number.isFinite(origin.port))) ||
    (origin.jumpHost !== null && typeof origin.jumpHost !== "string") ||
    !FILE_PROTOCOLS.has(String(origin.protocol))
  ) {
    return null;
  }
  return {
    profileId: origin.profileId as string | null,
    name: origin.name,
    protocol: origin.protocol as TransferOrigin["protocol"],
    host: origin.host,
    port: origin.port as number | null,
    username: origin.username,
    jumpHost: origin.jumpHost as string | null,
  };
}

function originForProfile(profile: ConnectionProfile): TransferOrigin {
  return {
    profileId: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    jumpHost: profile.jumpHost ? `${profile.jumpHost.host}:${profile.jumpHost.port || 22}` : null,
  };
}

export interface TransferScheduleStore {
  load(): Promise<TransferScheduleFile>;
  save(data: TransferScheduleFile): Promise<void>;
}

export function decodeTransferSchedules(value: unknown): TransferSchedule[] {
  if (
    !value ||
    typeof value !== "object" ||
    (value as { version?: unknown }).version !== 1 ||
    !Array.isArray((value as { schedules?: unknown }).schedules)
  ) {
    throw new Error("Unsupported scheduled-transfer store format.");
  }
  const seen = new Set<string>();
  const schedules: TransferSchedule[] = [];
  for (const raw of (value as { schedules: unknown[] }).schedules) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const origin = readOrigin(item.origin);
    if (
      typeof item.id !== "string" ||
      !item.id ||
      seen.has(item.id) ||
      typeof item.profileId !== "string" ||
      !item.profileId ||
      (item.direction !== "upload" && item.direction !== "download") ||
      typeof item.localPath !== "string" ||
      !path.isAbsolute(item.localPath) ||
      item.localPath.split(path.sep).includes("..") ||
      item.localPath.includes("\0") ||
      typeof item.remotePath !== "string" ||
      !path.posix.isAbsolute(item.remotePath) ||
      item.remotePath.split("/").includes("..") ||
      item.remotePath.includes("\0") ||
      !origin ||
      typeof item.runAt !== "number" ||
      !Number.isFinite(item.runAt) ||
      Math.abs(item.runAt) > 8.64e15 ||
      typeof item.createdAt !== "number" ||
      !Number.isFinite(item.createdAt) ||
      !["scheduled", "running", "done", "missed", "failed", "conflict", "canceled"].includes(String(item.status))
    ) {
      continue;
    }
    const expectedSource = isStamp(item.expectedSource) ? item.expectedSource : undefined;
    if (item.direction === "upload" && !expectedSource) continue;
    schedules.push({
      id: item.id,
      profileId: item.profileId,
      direction: item.direction,
      localPath: item.localPath,
      remotePath: item.remotePath,
      origin,
      jumpUsername:
        typeof item.jumpUsername === "string" ? item.jumpUsername : item.jumpUsername === null ? null : undefined,
      runAt: item.runAt,
      createdAt: item.createdAt,
      status: item.status as TransferScheduleStatus,
      expectedSource,
      transferId: typeof item.transferId === "string" ? item.transferId : undefined,
      message: typeof item.message === "string" ? item.message.slice(0, MAX_STATUS_MESSAGE) : undefined,
    });
    seen.add(item.id);
  }
  return schedules;
}

function isStamp(value: unknown): value is TransferFileStamp {
  if (!value || typeof value !== "object") return false;
  const stamp = value as Record<string, unknown>;
  return (
    typeof stamp.size === "number" &&
    Number.isFinite(stamp.size) &&
    typeof stamp.mtime === "number" &&
    Number.isFinite(stamp.mtime) &&
    typeof stamp.isDir === "boolean"
  );
}

export interface TransferSchedulerDeps {
  store: TransferScheduleStore;
  now(): number;
  getProfile(profileId: string): Promise<ConnectionProfile | null>;
  listSessions(): ReturnType<typeof sessionManager.list>;
  getSession(sessionId: string): BaseSession;
  isReusableSession(sessionId: string): boolean;
  connect(profileId: string): Promise<string>;
  disconnect(sessionId: string): Promise<void>;
  startTracked(
    direction: TransferDirection,
    sessionId: string,
    localPath: string,
    remotePath: string,
    options: { strict: true; expectedDestination: null; expectedSource?: TransferFileStamp },
  ): { transferId: string; done: Promise<TransferResult> };
  cancelTransfer(transferId: string): void;
  emit(channel: string, payload: unknown): void;
  stampLocal(filePath: string): Promise<TransferFileStamp | null>;
  setTimer(fn: () => void, delay: number): NodeJS.Timeout;
  clearTimer(timer: NodeJS.Timeout): void;
}

function defaultDeps(): TransferSchedulerDeps {
  return {
    store: new DataStore<TransferScheduleFile>("transfer-schedules.json", EMPTY_FILE),
    now: Date.now,
    getProfile: (profileId) => connectionStore.getRaw(profileId),
    listSessions: () => sessionManager.list(),
    getSession: (sessionId) => sessionManager.get(sessionId),
    isReusableSession: (sessionId) => sessionOwnership.hasOwners(sessionId),
    connect: async (profileId) => {
      const info = await sessionManager.connect({ profileId }, { owner: null, signInFor: signInFactoryFor(profileId) });
      return info.sessionId;
    },
    disconnect: (sessionId) => sessionManager.disconnect(sessionId),
    startTracked: (direction, sessionId, localPath, remotePath, options) =>
      transferManager.startTracked(direction, sessionId, localPath, remotePath, options),
    cancelTransfer: (transferId) => transferManager.cancel(transferId),
    emit: emitToRenderer,
    stampLocal,
    setTimer: (fn, delay) => setTimeout(fn, delay),
    clearTimer: (timer) => clearTimeout(timer),
  };
}

function validPath(value: string, remote: boolean): boolean {
  const segments = remote ? value.split("/") : value.split(path.sep);
  return (
    (remote ? path.posix.isAbsolute(value) : path.isAbsolute(value)) &&
    !segments.includes("..") &&
    !value.includes("\0")
  );
}

export class TransferScheduler {
  private schedules: TransferSchedule[] = [];
  private initializing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private runningDue = false;
  private mutationTail: Promise<void> = Promise.resolve();
  private cancelRequests = new Set<string>();
  private activeTransfers = new Map<string, string>();

  constructor(private readonly deps: TransferSchedulerDeps = defaultDeps()) {}

  async init(): Promise<void> {
    this.stopped = false;
    await this.initialize();
    this.armNext();
  }

  private initialize(): Promise<void> {
    this.initializing ??= this.deps.store
      .load()
      .then(async (file) => {
        this.schedules = decodeTransferSchedules(file);
        const now = this.deps.now();
        let changed = false;
        this.schedules = this.schedules.map((schedule) => {
          if (schedule.status === "scheduled" && schedule.runAt <= now) {
            changed = true;
            return { ...schedule, status: "missed", message: "Nexus was closed at the scheduled time." };
          }
          if (schedule.status === "running") {
            changed = true;
            return { ...schedule, status: "failed", message: "Nexus closed while this transfer was running." };
          }
          return schedule;
        });
        if (changed) await this.persist();
      })
      .catch((err) => {
        this.initializing = null;
        throw err;
      });
    return this.initializing;
  }

  async list(): Promise<TransferSchedule[]> {
    await this.initialize();
    return this.schedules.slice().sort((a, b) => a.runAt - b.runAt || a.createdAt - b.createdAt);
  }

  async create(request: TransferScheduleCreateRequest): Promise<TransferSchedule> {
    await this.initialize();
    const now = this.deps.now();
    if (!Number.isFinite(request.runAt) || Math.abs(request.runAt) > 8.64e15 || request.runAt <= now) {
      throw new Error("Choose a scheduled time in the future.");
    }
    if (!validPath(request.localPath, false) || !validPath(request.remotePath, true)) {
      throw new Error("Use an absolute local path and an absolute remote path without '..' segments.");
    }

    const profile = await this.deps.getProfile(request.profileId);
    if (!profile) throw new Error("That saved connection no longer exists.");
    if (!FILE_PROTOCOLS.has(profile.protocol)) {
      throw new Error("Scheduled transfers require a saved SFTP, SSH, FTP, or FTPS connection.");
    }

    let expectedSource: TransferFileStamp | undefined;
    if (request.direction === "upload") {
      const stamp = await this.deps.stampLocal(request.localPath);
      if (!stamp || stamp.isDir) throw new Error("Scheduled uploads need an existing local file, not a folder.");
      expectedSource = stamp;
    } else {
      const parent = await fsp.stat(path.dirname(request.localPath)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new Error("The local download folder must already exist.");
        throw err;
      });
      if (!parent.isDirectory()) throw new Error("The local download folder must already exist.");
      if ((await this.deps.stampLocal(request.localPath)) !== null) {
        throw new Error("Scheduled downloads only write to an empty destination. Choose a new file path.");
      }
    }

    const schedule: TransferSchedule = {
      id: randomUUID(),
      profileId: profile.id,
      direction: request.direction,
      localPath: request.localPath,
      remotePath: request.remotePath,
      origin: originForProfile(profile),
      jumpUsername: profile.jumpHost?.username ?? null,
      runAt: request.runAt,
      createdAt: now,
      status: "scheduled",
      expectedSource,
    };
    await this.serializeMutation(async () => {
      this.schedules.push(schedule);
      try {
        await this.persist();
      } catch (err) {
        this.schedules = this.schedules.filter((entry) => entry.id !== schedule.id);
        await this.persist().catch(() => undefined);
        throw err;
      }
    });
    this.announce(schedule);
    this.armNext();
    return schedule;
  }

  async cancel(id: string): Promise<void> {
    await this.initialize();
    await this.serializeMutation(async () => {
      const schedule = this.schedules.find((entry) => entry.id === id);
      if (!schedule || (schedule.status !== "scheduled" && schedule.status !== "running"))
        throw new Error("Only a waiting or running scheduled transfer can be canceled.");
      if (schedule.status === "scheduled") {
        await this.updateUnlocked(schedule, { status: "canceled", message: "Canceled by user." });
      } else if (!this.cancelRequests.has(id)) {
        await this.updateUnlocked(schedule, { message: "Canceling..." });
        this.cancelRequests.add(id);
        const transferId = this.activeTransfers.get(id);
        if (transferId) this.deps.cancelTransfer(transferId);
      }
    });
    this.armNext();
  }

  async dismiss(ids: readonly string[]): Promise<void> {
    await this.initialize();
    await this.serializeMutation(async () => {
      const wanted = new Set(ids);
      const removable = this.schedules.filter((entry) => wanted.has(entry.id));
      if (removable.some((entry) => entry.status === "scheduled" || entry.status === "running")) {
        throw new Error("Cancel a waiting transfer before removing it.");
      }
      const previous = this.schedules;
      this.schedules = previous.filter((entry) => !wanted.has(entry.id));
      try {
        await this.persist();
      } catch (err) {
        this.schedules = previous;
        await this.persist().catch(() => undefined);
        throw err;
      }
      for (const entry of removable) this.deps.emit(IPC.transferSchedule.removed, { scheduleId: entry.id });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private update(
    schedule: TransferSchedule,
    patch: Partial<TransferSchedule>,
    expectedStatus?: TransferScheduleStatus,
  ): Promise<boolean> {
    return this.serializeMutation(() => this.updateUnlocked(schedule, patch, expectedStatus));
  }

  private async updateUnlocked(
    schedule: TransferSchedule,
    patch: Partial<TransferSchedule>,
    expectedStatus?: TransferScheduleStatus,
  ): Promise<boolean> {
    const index = this.schedules.findIndex((entry) => entry.id === schedule.id);
    if (index === -1 || (expectedStatus && this.schedules[index]!.status !== expectedStatus)) return false;
    const previous = this.schedules[index]!;
    const updated = { ...previous, ...patch };
    this.schedules[index] = updated;
    try {
      await this.persist();
    } catch (err) {
      this.schedules[index] = previous;
      await this.persist().catch(() => undefined);
      throw err;
    }
    this.announce(updated);
    return true;
  }

  private async persist(): Promise<void> {
    await this.deps.store.save({ version: 1, schedules: this.schedules.map((entry) => ({ ...entry })) });
  }

  private announce(schedule: TransferSchedule): void {
    this.deps.emit(IPC.transferSchedule.updated, schedule);
  }

  private armNext(minimumDelay = 0): void {
    if (this.timer) this.deps.clearTimer(this.timer);
    this.timer = null;
    if (this.stopped || this.runningDue) return;
    const next = this.schedules.filter((entry) => entry.status === "scheduled").sort((a, b) => a.runAt - b.runAt)[0];
    if (!next) return;
    const delay = Math.max(minimumDelay, Math.min(MAX_TIMEOUT_MS, next.runAt - this.deps.now()));
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.runDue().catch((err) => {
        logger.error("transfer-scheduler", "Couldn't run scheduled transfers", err);
        this.armNext(5_000);
      });
    }, delay);
    this.timer.unref();
  }

  private async runDue(): Promise<void> {
    await this.initialize();
    if (this.stopped || this.runningDue) return;
    this.runningDue = true;
    try {
      while (!this.stopped) {
        const schedule = this.schedules
          .filter((entry) => entry.status === "scheduled" && entry.runAt <= this.deps.now())
          .sort((a, b) => a.runAt - b.runAt)[0];
        if (!schedule) break;
        if (!(await this.update(schedule, { status: "running", message: undefined }, "scheduled"))) continue;
        const running = this.schedules.find((entry) => entry.id === schedule.id)!;
        void this.runOne(running).catch((err) =>
          logger.error("transfer-scheduler", "Couldn't finish scheduled transfer", err),
        );
      }
    } finally {
      this.runningDue = false;
    }
    this.armNext();
  }

  private async runOne(schedule: TransferSchedule): Promise<void> {
    let sessionId: string | null = null;
    let ownedSession = false;
    let transferStarted = false;
    const checkCanceled = () => {
      if (this.cancelRequests.has(schedule.id)) throw new Error("Canceled by user.");
    };
    try {
      const profile = await this.deps.getProfile(schedule.profileId);
      checkCanceled();
      if (!profile || !FILE_PROTOCOLS.has(profile.protocol)) {
        throw new Error("The saved connection is missing or no longer supports file transfers.");
      }
      if (
        !sameServer(schedule.origin, originForProfile(profile)) ||
        (profile.jumpHost && schedule.jumpUsername !== profile.jumpHost.username)
      ) {
        throw new Error("The saved connection changed since this transfer was scheduled. Cancel and reschedule it.");
      }
      for (const existing of await this.deps.listSessions()) {
        if (existing.profileId !== schedule.profileId || !this.deps.isReusableSession(existing.sessionId)) continue;
        try {
          const current = this.deps.getSession(existing.sessionId);
          const origin = originOf(current.info);
          if (!origin || !sameServer(schedule.origin, origin)) continue;
          if (profile.jumpHost && current.info.jumpHostUsername !== profile.jumpHost.username) continue;
          sessionId = existing.sessionId;
          break;
        } catch {
          // A terminal-only SSH session does not provide the filesystem needed here.
        }
      }
      checkCanceled();
      if (!sessionId) {
        sessionId = await this.deps.connect(schedule.profileId);
        ownedSession = true;
      }
      checkCanceled();
      if (this.stopped) throw new Error("Nexus is closing; the scheduled transfer did not start.");
      const session = this.deps.getSession(sessionId);
      let expectedSource = schedule.expectedSource;
      if (schedule.direction === "download") {
        const source = await session.stat(schedule.remotePath);
        if (!source) throw new Error(`The remote source no longer exists: ${schedule.remotePath}`);
        if (source.isDir) throw new Error("Scheduled transfers do not support folders.");
        expectedSource = source;
      }

      checkCanceled();
      const started = this.deps.startTracked(schedule.direction, sessionId, schedule.localPath, schedule.remotePath, {
        strict: true,
        expectedDestination: null,
        expectedSource,
      });
      transferStarted = true;
      this.activeTransfers.set(schedule.id, started.transferId);
      const origin = originOf(session.info) ?? undefined;
      const item: TransferItem = {
        transferId: started.transferId,
        sessionId,
        direction: schedule.direction,
        name: path.basename(schedule.direction === "upload" ? schedule.localPath : schedule.remotePath),
        localPath: schedule.localPath,
        remotePath: schedule.remotePath,
        status: "queued",
        transferred: 0,
        total: expectedSource?.size ?? 0,
        bytesPerSec: 0,
        origin,
      };
      this.deps.emit(IPC.transfer.queued, item);
      try {
        await this.update(schedule, { transferId: started.transferId });
      } catch (err) {
        this.deps.cancelTransfer(started.transferId);
        await started.done;
        throw err;
      }
      const result = await started.done;
      if (result.ok) {
        await this.update(schedule, { status: "done", message: undefined });
      } else if (result.canceled) {
        await this.update(schedule, { status: "canceled", message: result.message ?? "Canceled by user." });
      } else if (result.conflict || result.stale) {
        await this.update(schedule, {
          status: "conflict",
          message: result.message ?? "The source or destination changed; review the transfer before retrying.",
        });
      } else {
        await this.update(schedule, {
          status: "failed",
          message: result.message ?? "The scheduled transfer did not finish and will not be retried automatically.",
        });
      }
    } catch (err) {
      await this.update(schedule, {
        status: !transferStarted && this.cancelRequests.has(schedule.id) ? "canceled" : "failed",
        message: (err instanceof Error ? err.message : String(err)).slice(0, MAX_STATUS_MESSAGE),
      });
    } finally {
      this.cancelRequests.delete(schedule.id);
      this.activeTransfers.delete(schedule.id);
      if (ownedSession && sessionId) {
        await this.deps
          .disconnect(sessionId)
          .catch((err) => logger.warn("transfer-scheduler", "Couldn't close the scheduled transfer connection", err));
      }
    }
  }
}

export const transferScheduler = new TransferScheduler();
