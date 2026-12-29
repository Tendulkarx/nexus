/**
 * transfers.json: unfinished transfers, so an interrupted one can be offered again after a restart. Holds paths,
 * sizes, times, a content fingerprint and an opaque temp token, never contents or credentials.
 *
 * The file may lag behind by a few seconds. That's safe: a transfer that finished just before a crash comes back as
 * paused, and retrying it finds the destination changed and asks.
 */
import * as path from "path";

import { logger } from "../logger.js";

import { DataStore } from "./data-store.js";

import type { TransferExpectation } from "./transfer-checks.js";
import type { TransferDirection, TransferFileStamp, TransferOrigin } from "@shared/ipc-contract";

/** New transfers are written soon; finished ones only shrink the file, so a long queue isn't rewritten constantly. */
const WRITE_SOON_MS = 250;
const WRITE_LATER_MS = 5_000;
const MAX_MESSAGE = 300;

export interface StoredTransfer {
  id: string;
  /** Of the run that started it; only tells transfers apart, sessions don't survive a restart. */
  sessionId: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  size: number;
  groupId?: string;
  groupName?: string;
  origin?: TransferOrigin;
  expected: TransferExpectation;
  resumeFingerprint?: string;
  resumeToken?: string;
  resumeStagedPath?: string;
  /** Why it stopped, if it had. */
  message?: string;
}

interface StoredRecord extends Omit<StoredTransfer, "origin"> {
  /** Index into `origins`: a folder's thousands of files share one. */
  origin?: number;
}
export interface TransferFile {
  version: number;
  origins: TransferOrigin[];
  transfers: StoredRecord[];
}

const EMPTY: TransferFile = { version: 1, origins: [], transfers: [] };

export function encodeTransfers(transfers: readonly StoredTransfer[]): TransferFile {
  const origins: TransferOrigin[] = [];
  const indexes = new Map<string, number>();
  const records = transfers.map(({ origin, message, ...rest }): StoredRecord => {
    const record: StoredRecord = { ...rest };
    if (message)
      record.message = message.startsWith("Partial needs review (") ? message : message.slice(0, MAX_MESSAGE);
    if (!origin) return record;
    const key = JSON.stringify(origin);
    let index = indexes.get(key);
    if (index === undefined) {
      index = origins.push(origin) - 1;
      indexes.set(key, index);
    }
    return { ...record, origin: index };
  });
  return { version: 1, origins, transfers: records };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function readStamp(v: unknown): TransferFileStamp | null | undefined {
  if (v === null) return null;
  if (!isObject(v) || typeof v.size !== "number" || typeof v.mtime !== "number") return undefined;
  return { size: v.size, mtime: v.mtime, isDir: v.isDir === true };
}

function readOrigin(v: unknown): TransferOrigin | undefined {
  if (!isObject(v)) return undefined;
  const { protocol, host } = v;
  if (protocol !== "ssh" && protocol !== "sftp" && protocol !== "ftp" && protocol !== "ftps") return undefined;
  if (typeof host !== "string" || !host) return undefined;
  return {
    profileId: text(v.profileId) ?? null,
    name: text(v.name) ?? host,
    protocol,
    host,
    port: typeof v.port === "number" ? v.port : null,
    username: typeof v.username === "string" ? v.username : "",
    jumpHost: text(v.jumpHost) ?? null,
  };
}

/** Entries that don't make sense (hand-edited, or from another version) are dropped rather than run. */
export function decodeTransfers(file: unknown): StoredTransfer[] {
  if (!isObject(file) || !Array.isArray(file.transfers)) return [];
  const origins = Array.isArray(file.origins) ? file.origins.map(readOrigin) : [];
  const seen = new Set<string>();
  const transfers: StoredTransfer[] = [];
  for (const raw of file.transfers as unknown[]) {
    if (!isObject(raw)) continue;
    const id = text(raw.id);
    const localPath = text(raw.localPath);
    const remotePath = text(raw.remotePath);
    const { direction } = raw;
    if (!id || seen.has(id) || !localPath || !remotePath) continue;
    if (direction !== "upload" && direction !== "download") continue;
    if (!path.isAbsolute(localPath) || localPath.split(path.sep).includes("..")) continue;
    if (localPath.includes("\0") || remotePath.includes("\0")) continue;
    seen.add(id);
    const expected: Record<string, unknown> = isObject(raw.expected) ? raw.expected : {};
    const resumeFingerprint =
      typeof raw.resumeFingerprint === "string" && /^[a-f0-9]{64}$/.test(raw.resumeFingerprint)
        ? raw.resumeFingerprint
        : undefined;
    const resumeToken =
      typeof raw.resumeToken === "string" && /^[a-f0-9-]{36}$/.test(raw.resumeToken) ? raw.resumeToken : undefined;
    const resumeStagedPath = text(raw.resumeStagedPath);
    transfers.push({
      id,
      sessionId: text(raw.sessionId) ?? "restored",
      direction,
      localPath,
      remotePath,
      size: typeof raw.size === "number" && raw.size > 0 ? raw.size : 0,
      groupId: text(raw.groupId),
      groupName: text(raw.groupName),
      origin: typeof raw.origin === "number" ? origins[raw.origin] : undefined,
      expected: { source: readStamp(expected.source), destination: readStamp(expected.destination) },
      ...(resumeToken && {
        resumeToken,
        ...(resumeFingerprint && { resumeFingerprint }),
        ...(resumeStagedPath && !resumeStagedPath.includes("\0") && { resumeStagedPath }),
      }),
      message: text(raw.message),
    });
  }
  return transfers;
}

export class TransferJournal {
  private timer: NodeJS.Timeout | null = null;
  private dueAt = 0;
  private snapshot: (() => StoredTransfer[]) | null = null;
  private savedEmpty = true;

  constructor(
    private readonly store: Pick<DataStore<TransferFile>, "load" | "save"> = new DataStore<TransferFile>(
      "transfers.json",
      EMPTY,
      { pretty: false },
    ),
  ) {}

  async load(): Promise<StoredTransfer[]> {
    const transfers = decodeTransfers(await this.store.load());
    this.savedEmpty = transfers.length === 0;
    return transfers;
  }

  /** Writes what `snapshot` returns at the time of writing. */
  schedule(snapshot: () => StoredTransfer[], soon: boolean): void {
    this.snapshot = snapshot;
    const delay = soon ? WRITE_SOON_MS : WRITE_LATER_MS;
    const dueAt = Date.now() + delay;
    if (this.timer) {
      if (this.dueAt <= dueAt) return;
      clearTimeout(this.timer);
    }
    this.dueAt = dueAt;
    this.timer = setTimeout(() => {
      void this.flush().catch((err) => logger.error("transfer-journal", "Couldn't save unfinished transfers", err));
    }, delay);
    this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const snapshot = this.snapshot;
    this.snapshot = null;
    if (!snapshot) return;
    const transfers = snapshot();
    if (transfers.length === 0 && this.savedEmpty) return;
    this.savedEmpty = transfers.length === 0;
    await this.store.save(encodeTransfers(transfers));
  }
}
