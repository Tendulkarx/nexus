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
 * (closeForSession) and on quit. A copy with changes that never reached the
 * server is kept, and the user told where, when its session ends. Quitting
 * notes what the user agreed to lose (reviewUnsynced / beginQuit), deletes
 * nothing until the app is about to exit, and then only copies that are still
 * exactly that (finishQuit). Whether a copy has changes is read from the
 * file itself when that's decided: file events arrive late, or not at all.
 *
 * No save overwrites a remote change silently: both this and the in-app
 * editor's quickSave compare the server's current contents with the version
 * the edit started from (remote-version.ts) and need an explicit yes when they
 * differ or can't be compared. The comparison is made before uploading and
 * again once the upload is complete, right before it replaces the file. A
 * change landing between that last check and the rename is not caught: neither
 * SFTP nor FTP has a conditional replace.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";

import { logger } from "../logger.js";

import { nativeEditPrompts, type EditPrompts } from "./edit-prompts.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { isSafeEntryName } from "./path-containment.js";
import {
  contentVersion,
  findConflict,
  readRemoteState,
  SaveConflictError,
  stateFromError,
  versionFor,
  type RemoteState,
} from "./remote-version.js";
import { markQuarantined, openDownloadedFile } from "./safe-open.js";
import { sessionManager } from "./session-manager.js";
import { isBinaryContent, isUtf8, PREVIEW_MAX_BYTES } from "./text-utils.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { BaseSession } from "./sessions/base-session.js";
import type {
  EditConflict,
  EditErrorEvent,
  EditQuickOpenResult,
  EditQuickSaveResult,
  EditSavedEvent,
} from "@shared/ipc-contract";

const SYNC_DEBOUNCE_MS = 400;
export const EDIT_TEMP_PREFIX = "nexus-edit-";

interface EditEntry {
  remotePath: string;
  name: string;
  sessionId: string;
  /** This edit's private temp folder: tempPath, and whatever the editor writes beside it. */
  dir: string;
  tempPath: string;
  watcher: fs.FSWatcher | null;
  /** The version last downloaded or uploaded: what the server should still have. */
  lastVersion: string;
  /** The local copy may have changes the server doesn't. See hasUnsynced(), which also looks at the file. */
  unsynced: boolean;
  /** localStamp() of the copy when its contents were last known to be `lastVersion`. */
  syncedStamp: string | null;
  timer: NodeJS.Timeout | null;
  /** The upload in progress, so saves of one file never overlap. */
  syncing: Promise<void> | null;
  resyncRequested: boolean;
}

/** Streamed: files edited externally can be any size. */
async function fileVersion(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return versionFor(hash.digest("hex"), size);
}

/** Changes with every save of the file; null if there's no file. Synchronous, so nothing can happen between it and a delete. */
function localStamp(filePath: string): string | null {
  try {
    const { ino, size, mtimeNs } = fs.statSync(filePath, { bigint: true });
    return `${ino}:${size}:${mtimeNs}`;
  } catch {
    return null;
  }
}

/** Finder's own file, never an editor's. */
const isEditorFile = (name: string) => path.basename(name) !== ".DS_Store";

const UNREADABLE = "unreadable";

/**
 * Everything in an edit's folder with its stamp, or null if there's nothing. A save by rename writes the new contents
 * under another name first, so the copy itself can look untouched while the user's changes sit beside it.
 */
function folderStamp(dir: string): string | null {
  try {
    const names = (fs.readdirSync(dir, { recursive: true }) as string[]).filter(isEditorFile).sort();
    return names.length ? JSON.stringify(names.map((name) => [name, localStamp(path.join(dir, name))])) : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : UNREADABLE;
  }
}

/** folderStamp() of a folder holding only the copy the server has. */
function syncedFolderStamp(entry: EditEntry): string {
  return JSON.stringify([[entry.name, entry.syncedStamp]]);
}

/**
 * Where an edit's changes are now, given its folder, or null if that's empty or gone. A file beside the copy is named
 * if the copy is missing or is what the server has. If nothing says which file has the changes, it's the folder. Also
 * the folder when it can't be read: never take that for "nothing left".
 */
function survivingPath(entry: EditEntry, dir = entry.dir): string | null {
  const copy = path.join(dir, entry.name);
  try {
    const names = fs.readdirSync(dir).filter(isEditorFile);
    const others = names.filter((name) => name !== entry.name);
    const hasCopy = names.length > others.length;
    if (others.length === 0) return hasCopy ? copy : null;
    const copyIsSynced = !hasCopy || localStamp(copy) === entry.syncedStamp;
    return others.length === 1 && copyIsSynced ? path.join(dir, others[0]!) : dir;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : dir;
  }
}

/** Unsynced copies by temp path, each with its folder's stamp when the user was asked about it. */
export type UnsyncedReview = ReadonlyMap<string, string | null>;

/** A copy that quitting left behind, because it isn't what the user agreed to lose. */
export interface KeptEdit {
  name: string;
  path: string;
}

type WatchFolder = (dir: string, listener: (event: string, filename: string | null) => void) => fs.FSWatcher;

/** The remote file's name, if it's usable as a local file name; otherwise "file". */
export function localNameFor(remotePath: string): string {
  const name = path.posix.basename(remotePath);
  return isSafeEntryName(name) ? name : "file";
}

export class EditManager {
  private edits = new Map<string, EditEntry>(); // key: temp file path
  /** Set while quitting: the copies finishQuit() may delete, each with the stamp its folder must still have. */
  private quitting: Map<string, string | null> | null = null;

  constructor(
    private readonly prompts: EditPrompts = nativeEditPrompts,
    /** Replaced in tests, which can't depend on when the OS reports a file event. */
    private readonly watchFolder: WatchFolder = (dir, listener) => fs.watch(dir, listener),
  ) {}

  async open(sessionId: string, remotePath: string): Promise<void> {
    this.assertNotQuitting();
    const session = sessionManager.get(sessionId);
    // Opening the same file again starts a fresh copy, as before.
    for (const entry of [...this.edits.values()]) {
      if (entry.sessionId === sessionId && entry.remotePath === remotePath) this.retire(entry);
    }

    const name = localNameFor(remotePath);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), EDIT_TEMP_PREFIX));
    const tempPath = path.join(dir, name);
    try {
      // Pull the full file down to disk, then hand it to an editor.
      await session.download(remotePath, tempPath, () => {}, new AbortController().signal);
      await markQuarantined(tempPath);
      const syncedStamp = localStamp(tempPath);
      const lastVersion = await fileVersion(tempPath);
      this.assertNotQuitting();
      const entry: EditEntry = {
        remotePath,
        name,
        sessionId,
        dir,
        tempPath,
        watcher: null,
        lastVersion,
        unsynced: false,
        syncedStamp,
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

  /** Reads a small text file for the in-app editor, with the version its saves are checked against. */
  async quickOpen(sessionId: string, remotePath: string): Promise<EditQuickOpenResult> {
    const data = await sessionManager.get(sessionId).readFile(remotePath, PREVIEW_MAX_BYTES);
    if (isBinaryContent(data)) return { status: "unsupported", reason: "binary" };
    if (data.length >= PREVIEW_MAX_BYTES) return { status: "unsupported", reason: "too-large" };
    if (!isUtf8(data)) return { status: "unsupported", reason: "encoding" };
    return { status: "ok", text: data.toString("utf-8"), version: contentVersion(data) };
  }

  /**
   * Save path for the in-app editor: uploads `content` through the session's
   * putFile (atomic, keeps the remote file's permissions) if the server still
   * has `expectedVersion`; otherwise uploads nothing and says why. The scratch
   * file putFile needs is private and deleted straight after.
   */
  async quickSave(
    sessionId: string,
    remotePath: string,
    content: string,
    expectedVersion: string,
    overwriteUnverified = false,
  ): Promise<EditQuickSaveResult> {
    const session = sessionManager.get(sessionId);
    const data = Buffer.from(content, "utf-8");
    const version = contentVersion(data);
    const current = await readRemoteState(session, remotePath, expectedVersion);
    // Already there, e.g. an earlier save that landed but lost its connection before the reply.
    if (current.kind === "present" && current.version === version) return { status: "saved", version };
    const refuse = (conflict: EditConflict): EditQuickSaveResult => {
      // A dropped connection isn't a question about the file: this throws "no active session" instead.
      if (conflict.reason === "unverified") sessionManager.get(sessionId);
      logger.warn("edit-manager", "Save needs confirmation", { sessionId, remotePath, reason: conflict.reason });
      return { status: "conflict", conflict };
    };
    const conflict = findConflict(current, expectedVersion, overwriteUnverified);
    if (conflict) return refuse(conflict);

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-quick-edit-"));
    const tempPath = path.join(dir, localNameFor(remotePath));
    try {
      await fsp.writeFile(tempPath, data, { mode: 0o600 });
      await session.putFile(tempPath, remotePath, async (remote) => {
        const now = await readRemoteState(remote, remotePath, expectedVersion);
        if (now.kind === "present" && now.version === version) return;
        const changed = findConflict(now, expectedVersion, overwriteUnverified);
        if (changed) throw new SaveConflictError(changed);
      });
      logger.info("edit-manager", "Quick-saved remote file", { sessionId, remotePath });
      return { status: "saved", version };
    } catch (err) {
      if (err instanceof SaveConflictError) return refuse(err.conflict);
      throw err;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private watch(entry: EditEntry): fs.FSWatcher {
    // Watch the folder, not the file: editors that save by rename replace the file's inode.
    const watcher = this.watchFolder(entry.dir, (_event, filename) => {
      if (filename && filename !== entry.name) return;
      if (!this.edits.has(entry.tempPath)) return;
      entry.unsynced = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => this.requestSync(entry), SYNC_DEBOUNCE_MS);
    });
    watcher.on("error", (err) => {
      // Saves can't be seen from here on, so the copy may hold changes nobody uploads.
      entry.unsynced = true;
      logger.warn("edit-manager", "Lost track of an externally edited file", { remotePath: entry.remotePath, err });
      const message = `Nexus stopped seeing saves to “${entry.name}”. Open it again to keep editing.`;
      emitToRenderer(IPC.edit.error, { path: entry.remotePath, message } satisfies EditErrorEvent);
    });
    return watcher;
  }

  private assertNotQuitting(): void {
    if (this.quitting) throw new Error("Nexus is quitting, so the file wasn't opened.");
  }

  private requestSync(entry: EditEntry): void {
    entry.timer = null;
    if (this.quitting) return; // finishQuit() looks at the file itself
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
    let scratch: string | null = null;
    try {
      scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-edit-check-"));
      // Upload a snapshot: the user may save again while a question is open.
      const snapshot = path.join(scratch, "upload");
      let version: string;
      // Taken before the copy, so a save during it leaves the stamp out of date.
      const stamp = localStamp(entry.tempPath);
      try {
        await fsp.copyFile(entry.tempPath, snapshot);
        version = await fileVersion(snapshot);
      } catch {
        // File briefly missing (atomic-save rename) — ignore this event.
        return;
      }
      if (version === entry.lastVersion) {
        entry.syncedStamp = stamp;
        // No real change, unless another save arrived meanwhile (its timer is running).
        if (!entry.timer) entry.unsynced = false;
        return;
      }

      const session = sessionManager.get(entry.sessionId); // throws if disconnected
      if (!(await this.uploadChecked(entry, session, snapshot, version, path.join(scratch, "current")))) {
        throw new Error(`“${entry.name}” wasn't uploaded. Your version is still in your editor; save there to try again.`);
      }
      entry.lastVersion = version;
      entry.syncedStamp = stamp;
      if (!entry.timer && !entry.resyncRequested) entry.unsynced = false;
      emitToRenderer(IPC.edit.saved, { path: entry.remotePath, name: entry.name } satisfies EditSavedEvent);
      logger.info("edit-manager", "Saved edit back to server", { remotePath: entry.remotePath });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      emitToRenderer(IPC.edit.error, { path: entry.remotePath, message } satisfies EditErrorEvent);
      logger.warn("edit-manager", "Failed to save edit", { remotePath: entry.remotePath, message });
    } finally {
      if (scratch) await fsp.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Uploads `snapshot` if the server still has the version this edit came from, or once the user agrees to replace
   * exactly what it has now: it's checked again after each answer, and again once the upload is complete. Resolves
   * false, with the server's copy untouched, if they don't agree.
   */
  private async uploadChecked(
    entry: EditEntry,
    session: BaseSession,
    snapshot: string,
    version: string,
    checkPath: string,
  ): Promise<boolean> {
    let expected = entry.lastVersion;
    let unverifiedAgreed = false;
    const check = async (fetch: () => Promise<void>): Promise<EditConflict | null> => {
      const current = await this.fetchedState(fetch, checkPath);
      if (current.kind === "present" && current.version === version) return null;
      return findConflict(current, expected, unverifiedAgreed);
    };
    const { signal } = new AbortController();
    for (;;) {
      let conflict = await check(() => session.download(entry.remotePath, checkPath, () => {}, signal));
      if (!conflict) {
        try {
          await session.putFile(snapshot, entry.remotePath, async (remote) => {
            const changed = await check(() => remote.fetch(entry.remotePath, checkPath));
            if (changed) throw new SaveConflictError(changed);
          });
          return true;
        } catch (err) {
          if (!(err instanceof SaveConflictError)) throw err;
          conflict = err.conflict; // ask about what that check found, or an unreadable file could loop without a question
        }
      }
      sessionManager.get(entry.sessionId); // a dropped connection is an error, not a question
      if (!(await this.prompts.confirmOverwrite(entry.name, entry.remotePath, conflict))) return false;
      // Closed while the question was open: the copy has been dealt with.
      if (this.quitting || !this.edits.has(entry.tempPath)) return false;
      if (conflict.currentVersion === null) unverifiedAgreed = true;
      else expected = conflict.currentVersion;
    }
  }

  /** The remote file's version, by copying it to `dest`: externally edited files can be too big to hold in memory. */
  private async fetchedState(fetch: () => Promise<void>, dest: string): Promise<RemoteState> {
    try {
      await fetch();
    } catch (err) {
      return stateFromError(err);
    }
    try {
      return { kind: "present", version: await fileVersion(dest) };
    } finally {
      await fsp.rm(dest, { force: true });
    }
  }

  /** Closes an edit, but keeps its contents (and says where) if they have changes the server never got. */
  private retire(entry: EditEntry): void {
    this.closeEntry(entry, true);
    const left = this.hasUnsynced(entry)
      ? this.keepContents(entry)
      : this.deleteIfStill(entry, syncedFolderStamp(entry));
    if (left !== null) this.prompts.reportKept(entry.name, left);
  }

  /**
   * Leaves an edit's temp folder alone and returns where its contents are; removes the folder only if it's empty. It
   * isn't moved while there's something in it: the editor may be about to finish a save by rename there.
   */
  private keepContents(entry: EditEntry): string | null {
    return survivingPath(entry) ?? this.deleteIfStill(entry, null);
  }

  /** Stops watching one edit and deletes its temp folder unless told to keep it. */
  private closeEntry(entry: EditEntry, keepFiles = false): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher?.close();
    this.edits.delete(entry.tempPath);
    if (keepFiles) return;
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true });
    } catch (err) {
      logger.warn("edit-manager", "Couldn't remove an edit's temp folder", { dir: entry.dir, err });
    }
  }

  closeForSession(sessionId: string): void {
    if (this.quitting) return; // every session closes then; finishQuit() deals with the copies
    for (const entry of [...this.edits.values()]) {
      if (entry.sessionId === sessionId) this.retire(entry);
    }
  }

  /** Looks at the folder too: a save whose event hasn't arrived yet counts, and so does one not renamed into place. */
  private hasUnsynced(entry: EditEntry): boolean {
    return entry.unsynced || folderStamp(entry.dir) !== syncedFolderStamp(entry);
  }

  /** The copies with changes the server doesn't have, as they are now, for the quit warning. */
  reviewUnsynced(): UnsyncedReview {
    return new Map(
      [...this.edits.values()]
        .filter((entry) => this.hasUnsynced(entry))
        .map((entry) => [entry.tempPath, folderStamp(entry.dir)]),
    );
  }

  /**
   * Quitting, given what the user agreed to lose. If any copy has changes that aren't in `review`, or was saved again
   * since, does nothing and returns false. Otherwise uploads and file watching stop, but every copy stays until
   * finishQuit(), since an editor can still save while connections close. `null` means nobody was asked.
   */
  beginQuit(review: UnsyncedReview | null): boolean {
    const now = this.reviewUnsynced();
    if (review) {
      for (const [tempPath, stamp] of now) {
        if (!review.has(tempPath) || review.get(tempPath) !== stamp) return false;
      }
    }
    this.quitting = new Map();
    for (const entry of this.edits.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.watcher?.close();
      entry.watcher = null;
      // The stamps that were checked, not fresh ones: a save landing right now must still show up later.
      if (!now.has(entry.tempPath)) this.quitting.set(entry.tempPath, syncedFolderStamp(entry));
      else if (review) this.quitting.set(entry.tempPath, now.get(entry.tempPath) ?? null);
    }
    return true;
  }

  /** The quit was called off after beginQuit(). The sessions are gone by then, so this ends each edit as they would have. */
  cancelQuit(): void {
    if (!this.quitting) return;
    this.quitting = null;
    for (const entry of [...this.edits.values()]) this.retire(entry);
  }

  /**
   * The app is about to exit: deletes the copies that are still what beginQuit() was told, and leaves and returns the
   * rest. Synchronous, for will-quit.
   */
  finishQuit(): KeptEdit[] {
    if (!this.quitting) this.beginQuit(null);
    const kept: KeptEdit[] = [];
    for (const entry of [...this.edits.values()]) {
      this.edits.delete(entry.tempPath);
      const agreed = this.quitting?.get(entry.tempPath);
      const left = agreed === undefined ? this.keepContents(entry) : this.deleteIfStill(entry, agreed);
      if (left === null) continue;
      kept.push({ name: entry.name, path: left });
      logger.warn("edit-manager", "Kept an edit that wasn't saved to the server", { path: left });
    }
    return kept;
  }

  /**
   * Deletes a copy unless its folder changed since it had `stamp` (null: it was empty); returns where it is if so. The
   * folder is moved away before it's looked at, so an editor saving by name can't slip in between the look and the
   * delete.
   */
  private deleteIfStill(entry: EditEntry, stamp: string | null): string | null {
    const aside = `${entry.dir}.closing`;
    try {
      fs.renameSync(entry.dir, aside);
    } catch (err) {
      if (!fs.existsSync(entry.dir)) return null; // someone else removed it
      logger.warn("edit-manager", "Couldn't move an edit's temp folder", { dir: entry.dir, err });
      return survivingPath(entry);
    }
    try {
      const now = folderStamp(aside);
      if (now === null || (now === stamp && now !== UNREADABLE)) {
        fs.rmSync(aside, { recursive: true, force: true });
        return null;
      }
      fs.renameSync(aside, entry.dir);
      return survivingPath(entry);
    } catch (err) {
      // An editor may have made the folder again under its old name: both are left.
      logger.warn("edit-manager", "Couldn't finish with an edit's temp folder", { dir: aside, err });
      return survivingPath(entry, aside);
    }
  }

  /** Resolves once no upload is running or queued behind one, for tests. */
  async uploadsSettled(): Promise<void> {
    for (;;) {
      const running = [...this.edits.values()].flatMap((entry) => entry.syncing ?? []);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  /** Temp files currently held, for tests and diagnostics. */
  openTempPaths(): string[] {
    return [...this.edits.keys()];
  }
}

export const editManager = new EditManager();
