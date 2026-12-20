/**
 * Crash-safe file replacement: write to a temp file in the same directory,
 * fsync it, then rename it over the target. rename(2) within one filesystem is
 * atomic, so a reader (or the app after a crash) sees either the old file or
 * the new one — never a half-written mix. Used by DataStore and by the
 * connection-sync shared file.
 */
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";

function tempPathFor(filePath: string): string {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
}

export interface AtomicWriteOptions {
  /** File mode for a newly created file. Default 0o600 (app data is per-user). */
  mode?: number;
  /**
   * Called right before the rename; returning false abandons this write (the
   * temp file is removed). DataStore uses it so an async write that lost a race
   * with the synchronous quit-time flush doesn't put older data back.
   */
  shouldCommit?: () => boolean;
}

/** Atomically replaces `filePath` with `data`. Returns false if `shouldCommit` vetoed the rename. */
export async function writeFileAtomic(
  filePath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): Promise<boolean> {
  const tmp = tempPathFor(filePath);
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmp, "w", options.mode ?? 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    if (options.shouldCommit && !options.shouldCommit()) {
      await fsp.rm(tmp, { force: true });
      return false;
    }
    await fsp.rename(tmp, filePath);
  } catch (err) {
    if (handle) await handle.close().catch(() => undefined);
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await syncDirectory(path.dirname(filePath));
  return true;
}

/** Synchronous twin of writeFileAtomic, for quit-time flushes where the event loop may not run again. */
export function writeFileAtomicSync(filePath: string, data: string | Buffer, options: { mode?: number } = {}): void {
  const tmp = tempPathFor(filePath);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w", options.mode ?? 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already failing.
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Already failing.
    }
    throw err;
  }
}

/** Makes the rename itself durable. Best effort: not every filesystem lets you fsync a directory. */
async function syncDirectory(dir: string): Promise<void> {
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(dir, "r");
    await handle.sync();
  } catch {
    // Best effort.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
