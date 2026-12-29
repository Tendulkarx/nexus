/**
 * Compares two local folder trees by relative path, size and mtime — the
 * same "probably equal" test sync uses, without reading file contents.
 * Each side's walk stops at MAX_FILES so pointing it at a huge tree (your
 * home folder) returns a partial answer instead of hanging.
 */
import * as path from "path/posix";
import * as nodePath from "path";
import * as fsp from "fs/promises";
import * as fs from "fs";
import { randomBytes } from "crypto";

import { localFsService } from "../local-fs.js";
import { stampLocal } from "../transfer-checks.js";
import { isSafeRelPath, resolveLocalInside } from "../path-containment.js";
import { PREVIEW_MAX_BYTES, toTextPreview } from "../text-utils.js";
import { contentVersion, MISSING_VERSION, versionFor } from "../remote-version.js";
import { hashFile } from "../sessions/transfer-resume.js";

import type {
  FolderCompareApplyRequest,
  FolderCompareApplyResult,
  FolderCompareDiffRequest,
  FolderCompareDiffResult,
  FolderCompareEntry,
  FolderCompareResult,
  FolderCompareSide,
  TransferFileStamp,
} from "@shared/ipc-contract";

export const MAX_FILES = 20_000;

/** Local filesystems report full mtime precision, but copies via FAT/SMB round to 2 s. */
const MTIME_TOLERANCE_MS = 2_000;

export interface TreeFile extends FolderCompareSide {
  relPath: string;
}

/** Pure comparison of two file lists, sorted by path. */
export function compareFileLists(left: TreeFile[], right: TreeFile[]): FolderCompareEntry[] {
  const rightByPath = new Map(right.map((f) => [f.relPath, f]));
  const entries: FolderCompareEntry[] = [];
  for (const l of left) {
    const r = rightByPath.get(l.relPath);
    rightByPath.delete(l.relPath);
    const leftSide = { size: l.size, mtime: l.mtime };
    if (!r) {
      entries.push({ relPath: l.relPath, status: "left-only", left: leftSide });
      continue;
    }
    const same = l.size === r.size && Math.abs(l.mtime - r.mtime) <= MTIME_TOLERANCE_MS;
    entries.push({
      relPath: l.relPath,
      status: same ? "same" : "different",
      left: leftSide,
      right: { size: r.size, mtime: r.mtime },
    });
  }
  for (const r of rightByPath.values()) {
    entries.push({ relPath: r.relPath, status: "right-only", right: { size: r.size, mtime: r.mtime } });
  }
  return entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

async function walk(root: string, relBase: string, out: TreeFile[]): Promise<boolean> {
  let listing;
  try {
    listing = await localFsService.list(relBase ? path.join(root, relBase) : root);
  } catch (err) {
    // An unreadable root is the user's mistake and should surface; an unreadable
    // subfolder (permissions, a vanished mount) shouldn't sink the whole compare.
    if (!relBase) throw err;
    return false;
  }
  for (const entry of listing.entries) {
    if (out.length >= MAX_FILES) return true;
    const relPath = relBase ? path.join(relBase, entry.name) : entry.name;
    // Symlinked directories aren't followed: a link loop would never end.
    if (entry.isDir && !entry.symlink) {
      if (await walk(root, relPath, out)) return true;
    } else if (!entry.isDir) {
      out.push({ relPath, size: entry.size, mtime: entry.mtime });
    }
  }
  return false;
}

export async function compareFolders(left: string, right: string): Promise<FolderCompareResult> {
  const leftFiles: TreeFile[] = [];
  const rightFiles: TreeFile[] = [];
  const [leftCut, rightCut] = await Promise.all([walk(left, "", leftFiles), walk(right, "", rightFiles)]);
  return { entries: compareFileLists(leftFiles, rightFiles), truncated: leftCut || rightCut };
}

export async function diffFolderFile(request: FolderCompareDiffRequest): Promise<FolderCompareDiffResult> {
  if (!isSafeRelPath(request.relPath)) throw new Error(`Refusing unsafe folder path "${request.relPath}"`);
  const leftPath = resolveLocalInside(request.leftRoot, request.relPath);
  const rightPath = resolveLocalInside(request.rightRoot, request.relPath);
  async function readSide(filePath: string) {
    const before = await stampLocal(filePath);
    const buffer = await localFsService.readFile(filePath, PREVIEW_MAX_BYTES).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    const version = before ? await fileVersion(filePath) : MISSING_VERSION;
    const after = await stampLocal(filePath);
    if (before !== null && after !== null && !stampsMatch(before, after)) {
      throw new Error("A file changed while the preview was being read. Preview it again.");
    }
    if ((before === null) !== (after === null)) {
      throw new Error("A file appeared or disappeared while the preview was being read. Preview it again.");
    }
    if (buffer && buffer.length < PREVIEW_MAX_BYTES && contentVersion(buffer) !== version)
      throw new Error("A file changed while the preview was being read. Preview it again.");
    return buffer
      ? { preview: toTextPreview(buffer), stamp: after, version }
      : {
          preview: { text: "", size: 0, truncated: false, isBinary: false },
          stamp: null,
          version,
        };
  }
  const [left, right] = await Promise.all([readSide(leftPath), readSide(rightPath)]);
  return {
    left: { ...left.preview, stamp: left.stamp, version: left.version },
    right: { ...right.preview, stamp: right.stamp, version: right.version },
  };
}

function stampsMatch(expected: TransferFileStamp | null, now: TransferFileStamp | null): boolean {
  if (!expected || !now) return expected === now;
  if (expected.size !== now.size || expected.isDir !== now.isDir) return false;
  return expected.mtime === now.mtime;
}

async function fileVersion(filePath: string): Promise<string> {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile()) throw new Error("Not a regular file");
    return versionFor(await hashFile(filePath), stat.size);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return MISSING_VERSION;
    throw err;
  }
}

async function assertResolvedInside(root: string, target: string): Promise<void> {
  const rootResolved = await fsp.realpath(root);
  let existing = target;
  const missing: string[] = [];
  let targetResolved: string;
  while (true) {
    try {
      targetResolved = nodePath.resolve(await fsp.realpath(existing), ...missing.reverse());
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = nodePath.dirname(existing);
      if (parent === existing) throw err;
      missing.push(nodePath.basename(existing));
      existing = parent;
    }
  }
  const rootPrefix = rootResolved.endsWith(nodePath.sep) ? rootResolved : `${rootResolved}${nodePath.sep}`;
  if (targetResolved !== rootResolved && !targetResolved.startsWith(rootPrefix)) {
    throw new Error("Refusing to copy through a path that resolves outside the selected folder.");
  }
}

export async function applyFolderCompare(request: FolderCompareApplyRequest): Promise<FolderCompareApplyResult> {
  if (!isSafeRelPath(request.relPath)) throw new Error(`Refusing unsafe folder path "${request.relPath}"`);
  const sourceRoot = request.direction === "left-to-right" ? request.leftRoot : request.rightRoot;
  const destinationRoot = request.direction === "left-to-right" ? request.rightRoot : request.leftRoot;
  const source = resolveLocalInside(sourceRoot, request.relPath);
  const destination = resolveLocalInside(destinationRoot, request.relPath);
  await assertResolvedInside(sourceRoot, source);
  await assertResolvedInside(destinationRoot, destination);

  let sourceNow: TransferFileStamp | null;
  let destinationNow: TransferFileStamp | null;
  try {
    sourceNow = await stampLocal(source);
    destinationNow = await stampLocal(destination);
  } catch {
    return {
      status: "conflict",
      reason: "unverified",
      currentSource: null,
      currentDestination: null,
    };
  }

  if (!sourceNow) {
    return {
      status: "conflict",
      reason: "source-missing",
      currentSource: null,
      currentDestination: destinationNow,
    };
  }
  if (!stampsMatch(request.expectedSource, sourceNow)) {
    return {
      status: "conflict",
      reason: "source-changed",
      currentSource: sourceNow,
      currentDestination: destinationNow,
    };
  }
  if (sourceNow.isDir) throw new Error("Folder entries are not copied by file comparison.");

  let sourceVersion: string;
  let destinationVersion: string;
  try {
    [sourceVersion, destinationVersion] = await Promise.all([fileVersion(source), fileVersion(destination)]);
  } catch {
    return { status: "conflict", reason: "unverified", currentSource: sourceNow, currentDestination: destinationNow };
  }
  if (sourceVersion !== request.expectedSourceVersion) {
    return {
      status: "conflict",
      reason: "source-changed",
      currentSource: sourceNow,
      currentDestination: destinationNow,
    };
  }
  if (
    destinationVersion !== request.expectedDestinationVersion ||
    !stampsMatch(request.expectedDestination, destinationNow)
  ) {
    return {
      status: "conflict",
      reason: "destination-changed",
      currentSource: sourceNow,
      currentDestination: destinationNow,
      currentDestinationVersion: destinationVersion,
    };
  }

  const destinationDir = nodePath.dirname(destination);
  const temp = nodePath.join(
    destinationDir,
    `.${nodePath.basename(destination)}.${process.pid}.${randomBytes(4).toString("hex")}.nexus-copy`,
  );
  let created = false;
  try {
    await fsp.mkdir(destinationDir, { recursive: true });
    await fsp.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
    created = true;
    const handle = await fsp.open(temp, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }

    const finalSource = await stampLocal(source);
    const finalDestination = await stampLocal(destination);
    if (!stampsMatch(request.expectedSource, finalSource)) {
      return {
        status: "conflict",
        reason: "source-changed",
        currentSource: finalSource,
        currentDestination: finalDestination,
      };
    }
    if (
      !stampsMatch(request.expectedDestination, finalDestination) ||
      (await fileVersion(source)) !== request.expectedSourceVersion ||
      (await fileVersion(destination)) !== request.expectedDestinationVersion ||
      (await fileVersion(temp)) !== request.expectedSourceVersion
    ) {
      return {
        status: "conflict",
        reason: "destination-changed",
        currentSource: finalSource,
        currentDestination: finalDestination,
      };
    }
    await assertResolvedInside(sourceRoot, source);
    await assertResolvedInside(destinationRoot, destination);
    const syncStamp = (p: string): TransferFileStamp | null => {
      try {
        const st = fs.lstatSync(p);
        return { size: st.size, mtime: st.mtimeMs, isDir: !st.isFile() };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    };
    const sourceFinal = syncStamp(source);
    const destinationFinal = syncStamp(destination);
    if (
      !stampsMatch(request.expectedSource, sourceFinal) ||
      !stampsMatch(request.expectedDestination, destinationFinal)
    ) {
      return {
        status: "conflict",
        reason: !stampsMatch(request.expectedSource, sourceFinal) ? "source-changed" : "destination-changed",
        currentSource: sourceFinal,
        currentDestination: destinationFinal,
      };
    }
    fs.renameSync(temp, destination);
    created = false;
  } finally {
    if (created) await fsp.rm(temp, { force: true }).catch(() => undefined);
  }
  const saved = await stampLocal(destination);
  if (!saved) throw new Error("The destination was copied but couldn't be rechecked.");
  return { status: "copied", stamp: saved };
}
