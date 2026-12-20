/**
 * Guards for paths built from names we don't control: directory entries a
 * server sent us, or relative paths that came back from the renderer (sync
 * plans). A hostile server could otherwise list an entry named "../../.ssh/x"
 * and have a download write outside the folder the user picked.
 */
import * as path from "path";

/** A single directory-entry name that is safe to join onto a parent: no separators, no "." / "..", no NUL. */
export function isSafeEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

/** A posix-style relative path ("a/b/c.txt") whose every segment is a safe entry name. */
export function isSafeRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.startsWith("/")) return false;
  return relPath.split("/").every(isSafeEntryName);
}

/** Joins `relPath` onto a local root and throws unless the result stays inside it. */
export function resolveLocalInside(root: string, relPath: string): string {
  if (!isSafeRelPath(relPath)) throw new Error(`Refusing unsafe path "${relPath}"`);
  const base = path.resolve(root);
  const full = path.resolve(base, ...relPath.split("/"));
  if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
    throw new Error(`Refusing path outside ${root}: "${relPath}"`);
  }
  return full;
}

/** Joins `relPath` onto a remote (posix) root and throws unless the result stays inside it. */
export function resolveRemoteInside(root: string, relPath: string): string {
  if (!isSafeRelPath(relPath)) throw new Error(`Refusing unsafe path "${relPath}"`);
  const base = path.posix.normalize(root);
  const full = path.posix.join(base, relPath);
  if (base === ".") return full; // relative root (no home dir reported); safe segments can't climb out
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (full !== base && !full.startsWith(prefix)) {
    throw new Error(`Refusing path outside ${root}: "${relPath}"`);
  }
  return full;
}
