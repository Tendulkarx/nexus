/**
 * Find bar rules (⌘F over a terminal, terminal-find-bar.tsx): pattern
 * validation and the match counter's wording. Pure, so it is unit tested
 * (terminal-search.test.ts).
 */

/** @xterm/addon-search highlights at most this many matches; its count stops there too. */
export const SEARCH_HIGHLIGHT_LIMIT = 1000;

/** False only for a regex that doesn't compile (plain text always searches). */
export function isSearchablePattern(query: string, regex: boolean): boolean {
  if (!regex) return true;
  try {
    new RegExp(query);
    return true;
  } catch {
    return false;
  }
}

export interface SearchResults {
  /** 0-based index of the current match, or -1 when none is selected. */
  index: number;
  count: number;
}

/** "3 of 12", "1000+ matches", "No results", "Invalid pattern"; empty while there's nothing to search for. */
export function describeSearchResults(query: string, valid: boolean, results: SearchResults | null): string {
  if (!query) return "";
  if (!valid) return "Invalid pattern";
  if (!results) return "";
  if (results.count <= 0) return "No results";
  const count = results.count >= SEARCH_HIGHLIGHT_LIMIT ? `${SEARCH_HIGHLIGHT_LIMIT}+` : String(results.count);
  if (results.index < 0) return `${count} match${results.count === 1 ? "" : "es"}`;
  return `${results.index + 1} of ${count}`;
}
