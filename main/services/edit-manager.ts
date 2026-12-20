/**
 * "Edit in default app" round-trip: downloads a remote file to a temp path,
 * opens it in an editor, watches the temp file, and re-uploads to the server
 * on each save. Emits edit:saved / edit:error events.
 *
 * Every edit gets its own private temp folder (fs.mkdtemp), so two remote
 * files with the same name (/etc/a/default.conf and /etc/b/default.conf) can
 * never share a temp path and upload over each other. The file is opened
 * through safe-open.ts (types that would execute go to the text editor) and is
 * quarantined. Temp folders are removed when the session closes
 * (closeForSession) and on quit (closeAll, which main/index.ts already calls
 * from before-quit).
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";

import { logger } from "../logger.js";

import { emitToRenderer } from "./ipc-emitter.js";
import { isSafeEntryName } from "./path-containment.js";
import { markQuarantined, openDownloadedFile } from "./safe-open.js";
import { sessionManager } from "./session-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { EditErrorEvent, EditSavedEvent } from "@shared/ipc-contract";

const SYNC_DEBOUNCE_MS = 400;
export const EDIT_TEMP_PREFIX = "nexus-edit-";

interface EditEntry {
  remotePath: string;
  name: string;
  sessionId: string;
  /** This edit's private temp folder (holds only tempPath). */
  dir: string;
  tempPath: string;
  watcher: fs.FSWatcher | null;
  lastHash: string;
  timer: NodeJS.Timeout | null;
  /** The upload in progress, so saves of one file never overlap. */
  syncing: Promise<void> | null;
  resyncRequested: boolean;
}

async function hashFile(filePath: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  return createHash("sha1").update(data).digest("hex");
}

/** The remote file's name, if it's usable as a local file name; otherwise "file". */
export function localNameFor(remotePath: string): string {
  const name = path.posix.basename(remotePath);
  return isSafeEntryName(name) ? name : "file";
}

export class EditManager {
  private edits = new Map<string, EditEntry>(); // key: temp file path

  async open(sessionId: string, remotePath: string): Promise<void> {
    const session = sessionManager.get(sessionId);
    // Opening the same file again starts a fresh copy, as before.
    for (const entry of [...this.edits.values()]) {
      if (entry.sessionId === sessionId && entry.remotePath === remotePath) this.closeEntry(entry);
    }

    const name = localNameFor(remotePath);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), EDIT_TEMP_PREFIX));
    const tempPath = path.join(dir, name);
    try {
      // Pull the full file down to disk, then hand it to an editor.
      await session.download(remotePath, tempPath, () => {}, new AbortController().signal);
      await markQuarantined(tempPath);
      const lastHash = await hashFile(tempPath);
      const entry: EditEntry = {
        remotePath,
        name,
        sessionId,
        dir,
        tempPath,
        watcher: null,
        lastHash,
        timer: null,
        syncing: null,
        resyncRequested: false,
      };
      this.edits.set(tempPath, entry);
      entry.watcher = this.watch(entry);
      await openDownloadedFile(tempPath);
    } catch (err) {
      const entry = this.edits.get(tempPath);
      if (entry) this.closeEntry(entry);
      else fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    logger.info("edit-manager", "Editing remote file", { sessionId, remotePath, tempPath });
  }

  /**
   * Save path for the in-app quick editor: writes `content` to a scratch
   * temp file and uploads it via the session's putFile (atomic, keeps the
   * remote file's permissions), without a download or watcher.
   */
  async quickSave(sessionId: string, remotePath: string, content: string): Promise<void> {
    const session = sessionManager.get(sessionId);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-quick-edit-"));
    const tempPath = path.join(dir, localNameFor(remotePath));
    try {
      await fsp.writeFile(tempPath, content, { encoding: "utf-8", mode: 0o600 });
      await session.putFile(tempPath, remotePath);
      logger.info("edit-manager", "Quick-saved remote file", { sessionId, remotePath });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private watch(entry: EditEntry): fs.FSWatcher {
    // Watch the folder, not the file: editors that save by rename replace the file's inode.
    return fs.watch(entry.dir, (_event, filename) => {
      if (filename && filename.toString() !== entry.name) return;
      if (!this.edits.has(entry.tempPath)) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => this.requestSync(entry), SYNC_DEBOUNCE_MS);
    });
  }

  private requestSync(entry: EditEntry): void {
    entry.timer = null;
    if (entry.syncing) {
      entry.resyncRequested = true;
      return;
    }
    entry.syncing = this.sync(entry).finally(() => {
      entry.syncing = null;
      if (entry.resyncRequested && this.edits.has(entry.tempPath)) {
        entry.resyncRequested = false;
        this.requestSync(entry);
      }
    });
  }

  private async sync(entry: EditEntry): Promise<void> {
    let hash: string;
    try {
      hash = await hashFile(entry.tempPath);
    } catch {
      // File briefly missing (atomic-save rename) — ignore this event.
      return;
    }
    if (hash === entry.lastHash) return; // no real change

    try {
      const session = sessionManager.get(entry.sessionId); // throws if disconnected
      await session.putFile(entry.tempPath, entry.remotePath);
      entry.lastHash = hash;
      emitToRenderer(IPC.edit.saved, { path: entry.remotePath, name: entry.name } satisfies EditSavedEvent);
      logger.info("edit-manager", "Saved edit back to server", { remotePath: entry.remotePath });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      emitToRenderer(IPC.edit.error, { path: entry.remotePath, message } satisfies EditErrorEvent);
      logger.warn("edit-manager", "Failed to save edit", { remotePath: entry.remotePath, message });
    }
  }

  /** Stops watching one edit and deletes its temp folder. Synchronous so it also works during quit. */
  private closeEntry(entry: EditEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher?.close();
    this.edits.delete(entry.tempPath);
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true });
    } catch (err) {
      logger.warn("edit-manager", "Couldn't remove an edit's temp folder", { dir: entry.dir, err });
    }
  }

  closeForSession(sessionId: string): void {
    for (const entry of [...this.edits.values()]) {
      if (entry.sessionId === sessionId) this.closeEntry(entry);
    }
  }

  /** Stops every edit and deletes all their temp files (called on quit). */
  closeAll(): void {
    for (const entry of [...this.edits.values()]) this.closeEntry(entry);
  }

  /** Temp files currently held, for tests and diagnostics. */
  openTempPaths(): string[] {
    return [...this.edits.keys()];
  }
}

export const editManager = new EditManager();
