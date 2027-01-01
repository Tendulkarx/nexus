/**
 * Handing downloaded remote files to macOS without running them.
 *
 * shell.openPath() opens a file with its default app, and for many types that
 * means executing it (.command/.tool/.terminal run in Terminal, .app/.pkg
 * launch, .scpt/.workflow run, .py may open in Python Launcher, .webloc/.fileloc
 * follow a link, .html runs scripts in a browser). A file from a server is
 * untrusted, so only a conservative allow-list of plain document types goes to
 * the default app; everything else opens in the user's default text editor
 * (`open -t`, run with execFile — no shell).
 *
 * Downloaded temp files also get the com.apple.quarantine attribute, so
 * Gatekeeper treats them like any other download if someone does run one.
 */
import { execFile } from "child_process";
import * as path from "path";

import { shell } from "electron";

import { logger } from "../logger.js";

/** Types whose default macOS handler only displays or edits them. Lower-case, without the dot. */
const DEFAULT_APP_EXTENSIONS = new Set([
  // plain text / data
  "txt",
  "text",
  "md",
  "markdown",
  "log",
  "json",
  "jsonc",
  "yml",
  "yaml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "csv",
  "tsv",
  "properties",
  "plist",
  "diff",
  "patch",
  "rtf",
  // images, documents, media (Preview / QuickTime)
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "heic",
  "tif",
  "tiff",
  "bmp",
  "pdf",
  "mp3",
  "m4a",
  "wav",
  "aac",
  "mp4",
  "m4v",
  "mov",
]);

export type OpenMethod = "default-app" | "text-editor";

export function chooseOpenMethod(fileName: string): OpenMethod {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  return ext && DEFAULT_APP_EXTENSIONS.has(ext) ? "default-app" : "text-editor";
}

function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message));
      else resolve();
    });
  });
}

/** Opens a downloaded file for viewing/editing without letting its type make it run. */
export async function openDownloadedFile(filePath: string): Promise<void> {
  if (chooseOpenMethod(path.basename(filePath)) === "default-app") {
    const err = await shell.openPath(filePath);
    if (err) throw new Error(`Couldn't open the file in an editor: ${err}`);
    return;
  }
  try {
    await run("/usr/bin/open", ["-t", filePath]);
  } catch (err) {
    throw new Error(`Couldn't open the file in a text editor: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

/** Sets com.apple.quarantine on a downloaded file (best effort; macOS only). */
export async function markQuarantined(filePath: string): Promise<void> {
  if (process.platform !== "darwin") return;
  const stamp = Math.floor(Date.now() / 1000).toString(16);
  try {
    await run("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${stamp};Nexus;`, filePath]);
  } catch (err) {
    logger.warn("safe-open", "Couldn't set the quarantine attribute", { filePath, err });
  }
}
