/**
 * Which URLs belong to the app itself, for the navigation guards in
 * main/index.ts. Pure (paths and the dev-server URL are passed in) so it's
 * tested without Electron.
 */
import * as path from "path";
import { fileURLToPath } from "url";

/**
 * True for the electron-vite dev server's origin (in development) or a file
 * inside the built renderer folder (in production). Anything else — a remote
 * page, a dropped local .html file — is not the app and must not load in a
 * window that has the preload bridge.
 */
export function isAppUrl(url: string, devServerUrl: string | undefined, rendererDir: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (devServerUrl) {
    try {
      return parsed.origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== "file:") return false;
  let filePath: string;
  try {
    filePath = path.normalize(fileURLToPath(parsed));
  } catch {
    return false;
  }
  const root = path.normalize(rendererDir) + path.sep;
  return filePath.startsWith(root);
}

/** Links the app may hand to the system browser / mail client. */
export function isExternalLinkAllowed(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "mailto:";
  } catch {
    return false;
  }
}
