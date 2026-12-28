/**
 * Text details that decide whether a save changes only what the user changed:
 * line endings, and which line a search match means now. Pure, tested.
 */

/**
 * CodeMirror splits on every kind of line break and joins with "\n", which
 * would rewrite a whole CRLF file on the first save.
 * - "\n": plain; - "\r\n": every break is CRLF, put back when saving;
 * - "mixed": split only on "\n", so each "\r" stays in the text where it was.
 */
export type LineEnding = "\n" | "\r\n" | "mixed";

export function detectLineEnding(text: string): LineEnding {
  if (!text.includes("\r")) return "\n";
  return /\r(?!\n)|(?<!\r)\n/.test(text) ? "mixed" : "\r\n";
}

/** Matches remote-search.ts, which trims and caps the line it returns. */
const SNIPPET_MAX_CHARS = 300;

/**
 * The 1-based line to show for a search match: `line` if it still holds the matching text, else the
 * nearest line that does (the file or the open buffer has moved on since the search), else `line`
 * kept inside the document.
 */
export function locateLine(
  lineCount: number,
  lineText: (line: number) => string,
  line: number,
  snippet?: string,
): number {
  const target = Math.min(Math.max(1, Math.floor(line) || 1), lineCount);
  if (!snippet) return target;
  const matches = (n: number) =>
    n >= 1 && n <= lineCount && lineText(n).trim().slice(0, SNIPPET_MAX_CHARS) === snippet;
  for (let distance = 0; distance < lineCount; distance++) {
    if (matches(target - distance)) return target - distance;
    if (matches(target + distance)) return target + distance;
  }
  return target;
}

/** One spelling per path, so a file opened from the list and from a search is one document. */
export function normalizeRemotePath(path: string): string {
  return path.replace(/\/(?:\.?\/)+/g, "/");
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}
