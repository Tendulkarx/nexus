/**
 * Remembers the last folder shown on each side so a session reopens where it
 * was left: the remote folder per connection profile (sessions without a
 * profile aren't remembered) and one local folder for the whole app. Kept in
 * localStorage; the storage is a parameter so this is unit tested.
 */

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const REMOTE_PREFIX = "nexus:files:lastRemoteFolder:";
const LOCAL_KEY = "nexus:files:lastLocalFolder";
const MAX_PATH = 4096;

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** An absolute POSIX path we'd navigate to, else null. */
function usablePath(value: string | null): string | null {
  if (!value || value.length > MAX_PATH || !value.startsWith("/") || value.includes("\0")) return null;
  return value;
}

function read(key: string, storage: KeyValueStorage | null): string | null {
  try {
    return usablePath(storage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

function write(key: string, path: string, storage: KeyValueStorage | null): void {
  if (!usablePath(path)) return;
  try {
    storage?.setItem(key, path);
  } catch {
    // Storage full or unavailable: not worth bothering anyone about.
  }
}

export function lastRemoteFolder(profileId: string | null | undefined, storage = defaultStorage()): string | null {
  return profileId ? read(REMOTE_PREFIX + profileId, storage) : null;
}

export function rememberRemoteFolder(
  profileId: string | null | undefined,
  path: string,
  storage = defaultStorage(),
): void {
  if (profileId) write(REMOTE_PREFIX + profileId, path, storage);
}

export function lastLocalFolder(storage = defaultStorage()): string | null {
  return read(LOCAL_KEY, storage);
}

export function rememberLocalFolder(path: string, storage = defaultStorage()): void {
  write(LOCAL_KEY, path, storage);
}

/** "~" and "~/x" against `home`; anything else unchanged. For the Go to Folder field. */
export function expandTilde(input: string, home: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return `${home.replace(/\/+$/, "")}/${trimmed.slice(2)}`;
  return trimmed;
}

/** Resolves what someone typed into Go to Folder against the current folder: absolute, ~, or relative. */
export function resolveGoToPath(input: string, currentDir: string, home: string): string | null {
  const expanded = expandTilde(input, home);
  if (!expanded) return null;
  const joined = expanded.startsWith("/") ? expanded : `${currentDir.replace(/\/+$/, "")}/${expanded}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** POSIX parent ("/a/b" → "/a", "/a" → "/", "/" → "/"). */
export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i <= 0 ? "/" : trimmed.slice(0, i);
}
