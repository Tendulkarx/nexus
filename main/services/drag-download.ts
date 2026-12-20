/**
 * Downloads a remote file to a scratch temp path so it can be handed to
 * Chromium's "DownloadURL" drag mechanism — dragging a remote file out of the
 * file pane onto Finder to save it locally. See main/index.ts's `nexus-drag`
 * protocol handler, which fetches through this on drop.
 *
 * Each drag gets its own mkdtemp folder (names can't collide), the file is
 * quarantined like any download, and the folder is removed a few minutes
 * later (Finder has copied it by then) or on quit via cleanupDragDownloads().
 */
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";

import { localNameFor } from "./edit-manager.js";
import { markQuarantined } from "./safe-open.js";
import { sessionManager } from "./session-manager.js";

/** How long a drag's temp copy is kept for Chromium/Finder to read. */
export const DRAG_TEMP_TTL_MS = 10 * 60_000;

const tempDirs = new Map<string, NodeJS.Timeout>();

function removeDir(dir: string): void {
  const timer = tempDirs.get(dir);
  if (timer) clearTimeout(timer);
  tempDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}

export async function prepareDragDownload(sessionId: string, remotePath: string): Promise<string> {
  const session = sessionManager.get(sessionId);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-drag-"));
  const tempPath = path.join(dir, localNameFor(remotePath));
  try {
    await session.download(remotePath, tempPath, () => {}, new AbortController().signal);
    await markQuarantined(tempPath);
  } catch (err) {
    removeDir(dir);
    throw err;
  }
  const timer = setTimeout(() => removeDir(dir), DRAG_TEMP_TTL_MS);
  timer.unref?.();
  tempDirs.set(dir, timer);
  return tempPath;
}

/** Deletes every drag temp copy still around. Synchronous so it can run during quit. */
export function cleanupDragDownloads(): void {
  for (const dir of [...tempDirs.keys()]) removeDir(dir);
}
