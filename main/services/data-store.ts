/**
 * Generic cached JSON store persisted under app.getPath("userData").
 * Never stores data in the repository.
 *
 * Crash safety:
 * - Every write goes to a temp file in the same directory, is fsynced, then
 *   renamed over the real file (atomic-write.ts), so a crash mid-write leaves
 *   the previous version intact instead of a truncated file.
 * - Writes are serialised per store: one in flight at a time, and saves that
 *   arrive meanwhile coalesce into a single follow-up write of the latest data.
 * - A file that exists but doesn't parse is never silently replaced: it is
 *   renamed to "<name>.corrupt-<timestamp>.json", the store starts from its
 *   defaults and is marked `recovered` (connection sync checks this so an empty
 *   recovered store isn't mistaken for "the user deleted everything"), and the
 *   user is told once (data-store-recovery-notice.ts — kept out of this file so
 *   the store logic stays testable without Electron's dialog).
 * - A file that exists but can't be read (permissions, I/O error) blocks
 *   writes to that store rather than overwriting data we never saw.
 *
 * High-frequency stores (recent folders, activity log) pass `batchMs` so a
 * burst of saves becomes one write; their pending data is flushed on quit by
 * flushAllDataStores()/flushAllDataStoresSync() (the latter is also hooked to
 * app "will-quit" automatically the first time any store saves).
 */
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";

import { app } from "electron";

import { logger } from "../logger.js";

import { writeFileAtomic, writeFileAtomicSync } from "./atomic-write.js";

export interface DataStoreOptions {
  /** Coalesce saves for this long before writing (high-frequency stores). save() then resolves before the write. */
  batchMs?: number;
  /** Pretty-print the JSON. Default true; off for high-frequency stores. */
  pretty?: boolean;
}

export interface DataStoreRecovery {
  filename: string;
  filePath: string;
  /** Where the unreadable file was moved, or null if it couldn't be moved (writes to the store are then blocked). */
  backupPath: string | null;
  reason: string;
  at: number;
}

export type DataStoreRecoveryHandler = (recovery: DataStoreRecovery) => void;

const registry = new Set<DataStore<unknown>>();
const recoveries: DataStoreRecovery[] = [];

function defaultRecoveryHandler(recovery: DataStoreRecovery): void {
  void import("./data-store-recovery-notice.js")
    .then((m) => m.showRecoveryNotice(recovery))
    .catch((err) => logger.warn("data-store", "Couldn't show the data recovery notice", err));
}

let recoveryHandler: DataStoreRecoveryHandler = defaultRecoveryHandler;

/** Replaces how recoveries are surfaced (tests pass a spy; null restores the default dialog). */
export function setDataStoreRecoveryHandler(handler: DataStoreRecoveryHandler | null): void {
  recoveryHandler = handler ?? defaultRecoveryHandler;
}

/** Every store recovered from a corrupt file since launch. */
export function getDataStoreRecoveries(): readonly DataStoreRecovery[] {
  return recoveries;
}

/** "connections.json" → "connections.corrupt-2026-12-19T10-15-00-000Z.json" (same directory). */
export function corruptBackupPath(filePath: string, when: Date): string {
  const ext = path.extname(filePath) || ".json";
  const base = path.basename(filePath, path.extname(filePath));
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  return path.join(path.dirname(filePath), `${base}.corrupt-${stamp}${ext}`);
}

let quitHookInstalled = false;
function installQuitHook(): void {
  if (quitHookInstalled) return;
  quitHookInstalled = true;
  // Belt and braces: main/index.ts should also await flushAllDataStores() on
  // quit, but a synchronous flush here means batched data survives even if it doesn't.
  if (typeof app?.on === "function") app.on("will-quit", () => flushAllDataStoresSync());
}

/** Writes every store's pending (batched or in-flight) data. Await this before quitting. */
export async function flushAllDataStores(): Promise<void> {
  const results = await Promise.allSettled([...registry].map((store) => store.flush()));
  for (const result of results) {
    if (result.status === "rejected") logger.error("data-store", "Flush on quit failed", result.reason);
  }
}

/** Synchronous flush for the last moment of quit, when async work may never complete. */
export function flushAllDataStoresSync(): void {
  for (const store of registry) store.flushSync();
}

function sameShape(parsed: unknown, defaults: unknown): boolean {
  if (parsed === null || defaults === null) return parsed === defaults;
  if (Array.isArray(defaults)) return Array.isArray(parsed);
  return typeof parsed === typeof defaults && !Array.isArray(parsed);
}

export class DataStore<T> {
  private cache: T | null = null;
  private loading: Promise<T> | null = null;
  private filePath: string | null = null;
  private recoveryInfo: DataStoreRecovery | null = null;
  /** Set when the file on disk couldn't be read or moved aside: we refuse to overwrite it. */
  private writeBlocked: string | null = null;
  /** Bumped on every save(); compared with committedVersion to know whether disk is behind. */
  private version = 0;
  private committedVersion = 0;
  private flushing: Promise<void> | null = null;
  private batchTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly filename: string,
    private readonly defaultValue: T,
    private readonly options: DataStoreOptions = {},
  ) {
    registry.add(this as DataStore<unknown>);
  }

  /** Non-null when this store's file was corrupt at load and the store started from defaults. */
  get recovered(): DataStoreRecovery | null {
    return this.recoveryInfo;
  }

  private async getFilePath(): Promise<string> {
    if (!this.filePath) {
      const userDataPath = app.getPath("userData");
      await fsp.mkdir(userDataPath, { recursive: true });
      this.filePath = path.join(userDataPath, this.filename);
    }
    return this.filePath;
  }

  private defaults(): T {
    return structuredClone(this.defaultValue);
  }

  async load(): Promise<T> {
    if (this.cache !== null) return this.cache;
    // One read even if several callers ask at once — otherwise each would get
    // its own object and the later save would drop the earlier one's changes.
    this.loading ??= this.readFromDisk()
      .then((value) => {
        this.cache ??= value; // a save() during the read wins
        return this.cache;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async readFromDisk(): Promise<T> {
    const filePath = await this.getFilePath();
    let raw: string;
    try {
      raw = await fsp.readFile(filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return this.defaults();
      const reason = err instanceof Error ? err.message : String(err);
      this.writeBlocked = `couldn't read ${filePath} (${reason})`;
      logger.error("data-store", `Couldn't read ${this.filename}; leaving it untouched`, err);
      return this.defaults();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return this.recoverCorrupt(filePath, err instanceof Error ? err.message : String(err));
    }
    if (!sameShape(parsed, this.defaultValue)) {
      return this.recoverCorrupt(filePath, "unexpected contents");
    }
    return parsed as T;
  }

  private async recoverCorrupt(filePath: string, reason: string): Promise<T> {
    let backupPath: string | null = corruptBackupPath(filePath, new Date());
    try {
      await fsp.rename(filePath, backupPath);
    } catch (err) {
      backupPath = null;
      this.writeBlocked = `${filePath} is unreadable and couldn't be moved aside`;
      logger.error("data-store", `Couldn't move corrupt ${this.filename} aside`, err);
    }
    const recovery: DataStoreRecovery = { filename: this.filename, filePath, backupPath, reason, at: Date.now() };
    this.recoveryInfo = recovery;
    recoveries.push(recovery);
    logger.error("data-store", `${this.filename} was corrupt (${reason}); starting from defaults`, { backupPath });
    try {
      recoveryHandler(recovery);
    } catch (err) {
      logger.warn("data-store", "Recovery handler threw", err);
    }
    return this.defaults();
  }

  async save(data: T): Promise<void> {
    this.cache = data;
    this.version++;
    installQuitHook();
    if (this.options.batchMs && this.options.batchMs > 0) {
      this.batchTimer ??= setTimeout(() => {
        this.batchTimer = null;
        this.flush().catch((err) => logger.error("data-store", `Couldn't save ${this.filename}`, err));
      }, this.options.batchMs);
      return;
    }
    await this.flush();
  }

  /** Writes any unsaved data now; resolves once the disk holds everything saved so far. */
  flush(): Promise<void> {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (!this.flushing && this.committedVersion >= this.version) return Promise.resolve();
    this.flushing ??= (async () => {
      try {
        while (this.committedVersion < this.version) await this.writeLatest();
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  private async writeLatest(): Promise<void> {
    if (this.writeBlocked) throw new Error(`Not saving ${this.filename}: ${this.writeBlocked}`);
    const filePath = await this.getFilePath();
    // Snapshot synchronously so the version and the bytes agree.
    const version = this.version;
    const text = this.serialize();
    const committed = await writeFileAtomic(filePath, text, {
      shouldCommit: () => this.committedVersion < version,
    });
    if (committed) this.committedVersion = Math.max(this.committedVersion, version);
  }

  /** Synchronous flush (quit). Skipped when nothing is pending or the store is write-blocked. */
  flushSync(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.committedVersion >= this.version || this.writeBlocked || this.cache === null) return;
    try {
      let filePath = this.filePath;
      if (!filePath) {
        const userDataPath = app.getPath("userData");
        fs.mkdirSync(userDataPath, { recursive: true });
        filePath = this.filePath = path.join(userDataPath, this.filename);
      }
      writeFileAtomicSync(filePath, this.serialize());
      this.committedVersion = this.version;
    } catch (err) {
      logger.error("data-store", `Couldn't save ${this.filename} on quit`, err);
    }
  }

  private serialize(): string {
    return this.options.pretty === false ? JSON.stringify(this.cache) : JSON.stringify(this.cache, null, 2);
  }
}
