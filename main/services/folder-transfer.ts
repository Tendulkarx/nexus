/**
 * transfer:uploadFolder / transfer:downloadFolder — copies a whole folder by
 * walking it, creating the folders on the other side, and queueing every file
 * as an ordinary TransferManager transfer (so it shares the per-session queue,
 * progress, cancel and atomic writes). Each queued file is announced with
 * transfer:queued; the group logs/notifies once when its last file finishes.
 *
 * Safety: names are checked (no separators, "..", NUL) before being joined
 * onto a destination, and local symlinks are followed only to files inside
 * the folder being uploaded; symlinked folders are skipped so a loop can't
 * recurse forever. Problems with single entries are reported in `skipped`
 * rather than failing the whole folder.
 */
import { randomUUID } from "crypto";
import type { Dirent } from "fs";
import * as fsp from "fs/promises";
import * as path from "path";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { mapLimit } from "./concurrency.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { notify } from "./notification-service.js";
import { isSafeEntryName } from "./path-containment.js";
import { sessionManager } from "./session-manager.js";
import { transferManager, type TransferResult } from "./transfer-manager.js";
import type { BaseSession } from "./sessions/base-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  ActivityLogEventType,
  TransferDirection,
  TransferFolderRequest,
  TransferFolderResult,
  TransferFolderSkipped,
  TransferItem,
} from "@shared/ipc-contract";

/** Folders listed at once while walking a tree. */
export const WALK_CONCURRENCY = 8;
/** Refuse absurdly large trees up front rather than flooding the queue. */
export const MAX_FOLDER_FILES = 50_000;

export interface WalkedTree {
  /** posix-relative folder paths, parents before children ("" is the root itself and is not listed) */
  dirs: string[];
  files: { relPath: string; size: number }[];
  skipped: TransferFolderSkipped[];
}

function joinRel(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

function sortTree(tree: WalkedTree): WalkedTree {
  tree.dirs.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  tree.files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return tree;
}

function tooMany(): Error {
  return new Error(`This folder has more than ${MAX_FOLDER_FILES.toLocaleString("en-GB")} files; copy it in parts`);
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Walks a local folder. Symlinks are followed only to files inside it. */
export async function walkLocalTree(root: string): Promise<WalkedTree> {
  const realRoot = await fsp.realpath(root);
  const tree: WalkedTree = { dirs: [], files: [], skipped: [] };

  const visit = async (rel: string): Promise<void> => {
    const abs = rel ? path.join(root, ...rel.split("/")) : root;
    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (!rel) throw err;
      tree.skipped.push({ path: abs, reason: err instanceof Error ? err.message : "Couldn't read folder" });
      return;
    }
    const subdirs: string[] = [];
    for (const d of dirents) {
      const childRel = joinRel(rel, d.name);
      const childAbs = path.join(abs, d.name);
      if (!isSafeEntryName(d.name)) {
        tree.skipped.push({ path: childAbs, reason: "Unsupported file name" });
      } else if (d.isDirectory()) {
        subdirs.push(childRel);
      } else if (d.isFile()) {
        const size = (await fsp.stat(childAbs).catch(() => null))?.size ?? 0;
        tree.files.push({ relPath: childRel, size });
      } else if (d.isSymbolicLink()) {
        const real = await fsp.realpath(childAbs).catch(() => null);
        const st = real ? await fsp.stat(real).catch(() => null) : null;
        if (!real || !st) tree.skipped.push({ path: childAbs, reason: "Broken symbolic link" });
        else if (!isInside(realRoot, real))
          tree.skipped.push({ path: childAbs, reason: "Symbolic link leads outside the folder" });
        else if (st.isDirectory())
          tree.skipped.push({ path: childAbs, reason: "Symbolic link to a folder (not followed)" });
        else if (st.isFile()) tree.files.push({ relPath: childRel, size: st.size });
        else tree.skipped.push({ path: childAbs, reason: "Not a regular file" });
      } else {
        tree.skipped.push({ path: childAbs, reason: "Not a regular file" });
      }
      if (tree.files.length > MAX_FOLDER_FILES) throw tooMany();
    }
    tree.dirs.push(...subdirs);
    await mapLimit(subdirs, WALK_CONCURRENCY, (sub) => visit(sub));
  };

  await visit("");
  return sortTree(tree);
}

/** Walks a remote folder through the session. Server-supplied names are validated before use. */
export async function walkRemoteTree(session: Pick<BaseSession, "list">, root: string): Promise<WalkedTree> {
  const tree: WalkedTree = { dirs: [], files: [], skipped: [] };

  const visit = async (rel: string): Promise<void> => {
    const abs = rel ? path.posix.join(root, rel) : root;
    let entries;
    try {
      entries = (await session.list(abs)).entries;
    } catch (err) {
      if (!rel) throw err;
      tree.skipped.push({ path: abs, reason: err instanceof Error ? err.message : "Couldn't list folder" });
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.name === "." || entry.name === "..") continue;
      const childAbs = path.posix.join(abs, entry.name);
      if (!isSafeEntryName(entry.name)) {
        tree.skipped.push({ path: childAbs, reason: "Unsupported file name" });
      } else if (entry.isDir && entry.symlink) {
        tree.skipped.push({ path: childAbs, reason: "Symbolic link to a folder (not followed)" });
      } else if (entry.isDir) {
        subdirs.push(joinRel(rel, entry.name));
      } else {
        // Symlinked files are fetched through the link, like any file.
        tree.files.push({ relPath: joinRel(rel, entry.name), size: entry.size });
      }
      if (tree.files.length > MAX_FOLDER_FILES) throw tooMany();
    }
    tree.dirs.push(...subdirs);
    await mapLimit(subdirs, WALK_CONCURRENCY, (sub) => visit(sub));
  };

  await visit("");
  return sortTree(tree);
}

export interface FolderTransferDeps {
  getSession(sessionId: string): BaseSession;
  startTracked(
    direction: TransferDirection,
    sessionId: string,
    localPath: string,
    remotePath: string,
    options: { silent?: boolean },
  ): { transferId: string; done: Promise<TransferResult> };
  emit(channel: string, payload: unknown): void;
  recordActivity(type: ActivityLogEventType, message: string, detail?: string): Promise<void>;
  notify(title: string, body: string): void;
  mkdirLocal(dir: string): Promise<void>;
}

const defaultDeps: FolderTransferDeps = {
  getSession: (sessionId) => sessionManager.get(sessionId),
  startTracked: (direction, sessionId, localPath, remotePath, options) =>
    transferManager.startTracked(direction, sessionId, localPath, remotePath, options),
  emit: emitToRenderer,
  recordActivity: (type, message, detail) => activityLog.record(type, message, detail),
  notify: (title, body) => void notify(title, body),
  mkdirLocal: async (dir) => {
    await fsp.mkdir(dir, { recursive: true });
  },
};

function isUnder(dirRel: string, fileRel: string): boolean {
  return fileRel.startsWith(`${dirRel}/`);
}

export class FolderTransferService {
  constructor(private readonly deps: FolderTransferDeps = defaultDeps) {}

  upload(request: TransferFolderRequest): Promise<TransferFolderResult> {
    return this.run("upload", request);
  }

  download(request: TransferFolderRequest): Promise<TransferFolderResult> {
    return this.run("download", request);
  }

  private async run(direction: TransferDirection, request: TransferFolderRequest): Promise<TransferFolderResult> {
    const { sessionId, localPath, remotePath } = request;
    const session = this.deps.getSession(sessionId);
    const tree = direction === "upload" ? await walkLocalTree(localPath) : await walkRemoteTree(session, remotePath);

    // Create the destination folders, parents first. A folder that can't be made takes its files with it.
    const failedDirs: string[] = [];
    const makeDir = async (rel: string) => {
      const target = rel
        ? direction === "upload"
          ? path.posix.join(remotePath, rel)
          : path.join(localPath, ...rel.split("/"))
        : direction === "upload"
          ? remotePath
          : localPath;
      try {
        if (direction === "upload") await session.mkdir(target);
        else await this.deps.mkdirLocal(target);
      } catch (err) {
        if (!rel) throw err;
        failedDirs.push(rel);
        tree.skipped.push({ path: target, reason: err instanceof Error ? err.message : "Couldn't create folder" });
      }
    };
    await makeDir("");
    for (const dir of tree.dirs) {
      if (failedDirs.some((f) => dir === f || isUnder(f, dir))) continue;
      await makeDir(dir);
    }

    const groupId = randomUUID();
    const transferIds: string[] = [];
    const done: Promise<TransferResult>[] = [];
    for (const file of tree.files) {
      if (failedDirs.some((f) => isUnder(f, file.relPath))) continue;
      const local = path.join(localPath, ...file.relPath.split("/"));
      const remote = path.posix.join(remotePath, file.relPath);
      const started = this.deps.startTracked(direction, sessionId, local, remote, { silent: true });
      transferIds.push(started.transferId);
      done.push(started.done);
      const item: TransferItem = {
        transferId: started.transferId,
        sessionId,
        direction,
        name: path.posix.basename(file.relPath),
        localPath: local,
        remotePath: remote,
        status: "queued",
        transferred: 0,
        total: file.size,
        bytesPerSec: 0,
      };
      this.deps.emit(IPC.transfer.queued, item);
    }

    const folderName = path.basename(direction === "upload" ? localPath : remotePath) || remotePath;
    void this.summarise(direction, folderName, done);
    logger.info("folder-transfer", "Queued folder transfer", {
      groupId,
      direction,
      files: transferIds.length,
      skipped: tree.skipped.length,
    });
    return { groupId, transferIds, skipped: tree.skipped };
  }

  /** One activity-log entry and notification per folder, once every file has finished. */
  private async summarise(direction: TransferDirection, folderName: string, done: Promise<TransferResult>[]) {
    if (done.length === 0) return;
    const results = await Promise.all(done);
    if (results.every((r) => r.canceled)) return;
    const failed = results.filter((r) => !r.ok && !r.canceled).length;
    const verb = direction === "upload" ? "Uploaded" : "Downloaded";
    const message =
      failed > 0
        ? `${verb} ${folderName} with ${failed} of ${results.length} file(s) failed`
        : `${verb} ${folderName} (${results.length} file(s))`;
    this.deps
      .recordActivity(failed > 0 ? "transfer-error" : "transfer-done", message)
      .catch((err) => logger.warn("folder-transfer", "Failed to record activity log entry", err));
    this.deps.notify(failed > 0 ? "Folder transfer finished with errors" : "Folder transfer complete", message);
  }
}

export const folderTransferService = new FolderTransferService();
