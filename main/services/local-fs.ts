/**
 * Local filesystem browsing for the left pane. Pure Node fs — no shell.
 * Deleting moves items to the Bin (shell.trashItem) so a slip is recoverable.
 */
import * as fs from "fs/promises";
import * as syncFs from "fs";
import * as os from "os";
import * as path from "path";

import { shell } from "electron";

import { mapLimit } from "./concurrency.js";
import { writeFileAtomic } from "./atomic-write.js";
import { stampLocal } from "./transfer-checks.js";
import { contentVersion, MISSING_VERSION } from "./remote-version.js";

import type { DirListing, FsEntry, LocalRoots, LocalWriteFileResult } from "@shared/ipc-contract";

function formatMode(mode: number): string {
  const perms = ["r", "w", "x"];
  let out = "";
  for (let group = 2; group >= 0; group--) {
    for (let bit = 2; bit >= 0; bit--) {
      out += mode & (1 << (group * 3 + bit)) ? perms[2 - bit] : "-";
    }
  }
  return out;
}

/** Cap on concurrent lstat calls while listing a folder. */
const LIST_STAT_CONCURRENCY = 64;

export class LocalFsService {
  async list(dirPath?: string): Promise<DirListing> {
    const target = dirPath && dirPath.trim() ? dirPath : os.homedir();
    const dirents = await fs.readdir(target, { withFileTypes: true });

    // lstat every entry concurrently (capped) rather than one at a time: big folders list much faster.
    const results = await mapLimit(dirents, LIST_STAT_CONCURRENCY, async (dirent): Promise<FsEntry | null> => {
      const fullPath = path.join(target, dirent.name);
      try {
        const stat = await fs.lstat(fullPath);
        const isSymlink = stat.isSymbolicLink();
        let isDir = dirent.isDirectory();
        if (isSymlink) {
          try {
            isDir = (await fs.stat(fullPath)).isDirectory();
          } catch {
            // Broken symlink — treat as file.
          }
        }
        return {
          name: dirent.name,
          path: fullPath,
          isDir,
          size: stat.size,
          mtime: stat.mtimeMs,
          permissions: formatMode(stat.mode),
          symlink: isSymlink,
        };
      } catch {
        // Unreadable entry (permissions) — skip it rather than failing the listing.
        return null;
      }
    });

    return { path: target, entries: results.filter((e): e is FsEntry => e !== null) };
  }

  async roots(): Promise<LocalRoots> {
    const home = os.homedir();
    const volumes: FsEntry[] = [];
    try {
      const volNames = await fs.readdir("/Volumes", { withFileTypes: true });
      for (const v of volNames) {
        const fullPath = path.join("/Volumes", v.name);
        volumes.push({ name: v.name, path: fullPath, isDir: true, size: 0, mtime: 0 });
      }
    } catch {
      // /Volumes not readable — return home only.
    }
    return { home, volumes };
  }

  async readFile(filePath: string, maxBytes: number): Promise<Buffer> {
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async writeTextFileVerified(
    filePath: string,
    content: string,
    expectedVersion: string,
  ): Promise<LocalWriteFileResult> {
    // A symlink is a path to the real file, not the file to replace. Replacing
    // the link itself would silently change what the symlink means.
    let targetPath = filePath;
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink()) targetPath = await fs.realpath(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    const versionNow = (): string | null => {
      try {
        const stat = syncFs.statSync(targetPath);
        if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
        return contentVersion(syncFs.readFileSync(targetPath));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
        try {
          syncFs.lstatSync(targetPath);
          return null;
        } catch (lstatError) {
          return (lstatError as NodeJS.ErrnoException).code === "ENOENT" ? MISSING_VERSION : null;
        }
      }
    };
    const conflict = (): LocalWriteFileResult => {
      const currentVersion = versionNow();
      return {
        status: "conflict",
        reason: currentVersion === null ? "unverified" : currentVersion === MISSING_VERSION ? "missing" : "changed",
        currentVersion,
      };
    };
    if (versionNow() !== expectedVersion) return conflict();

    let mode: number;
    try {
      mode = syncFs.statSync(targetPath).mode & 0o777;
    } catch {
      mode = 0o600;
    }

    const committed = await writeFileAtomic(targetPath, Buffer.from(content, "utf-8"), {
      mode,
      shouldCommit: () => versionNow() === expectedVersion,
    });
    if (!committed) return conflict();

    const saved = await stampLocal(targetPath);
    if (!saved) throw new Error("The local file was written but couldn't be rechecked.");
    return { status: "saved", stamp: saved, version: contentVersion(Buffer.from(content, "utf-8")) };
  }

  async mkdir(dirPath: string): Promise<void> {
    await fs.mkdir(dirPath, { recursive: true });
  }

  async rename(from: string, to: string): Promise<void> {
    await fs.rename(from, to);
  }

  /**
   * Moves a file or folder to the Bin. Never falls back to a permanent delete:
   * if the Bin refuses (e.g. a volume without one), the user gets an error
   * rather than losing the item for good. `isDir` is kept for the IPC shape.
   */
  async delete(targetPath: string, _isDir: boolean): Promise<void> {
    try {
      await shell.trashItem(targetPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Couldn't move "${path.basename(targetPath)}" to the Bin, so it wasn't deleted (${reason})`, {
        cause: err,
      });
    }
  }
}

export const localFsService = new LocalFsService();
