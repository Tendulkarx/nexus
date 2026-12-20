/**
 * File-list ordering, shared by the file panes. One Intl.Collator for the
 * whole app (creating one per comparison, as localeCompare does internally,
 * is the slow part of sorting a big folder). Numeric so "file10" sorts after
 * "file9", base sensitivity so case and accents don't split names apart.
 * Folders always come first, whichever column and direction (like Finder's
 * "Keep folders on top"). Pure, so it's unit tested.
 */
import type { FsEntry } from "@shared/ipc-contract";
import { kindOf } from "./file-format";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export type SortKey = "name" | "size" | "modified" | "kind";
export type SortDirection = "asc" | "desc";
export interface SortOrder {
  key: SortKey;
  direction: SortDirection;
}

export const DEFAULT_SORT: SortOrder = { key: "name", direction: "asc" };

const SORT_KEYS: readonly SortKey[] = ["name", "size", "modified", "kind"];

/** Anything read back from storage, as a valid SortOrder. */
export function normalizeSort(value: unknown): SortOrder {
  const v = (typeof value === "object" && value !== null ? value : {}) as Partial<Record<keyof SortOrder, unknown>>;
  const key = SORT_KEYS.includes(v.key as SortKey) ? (v.key as SortKey) : DEFAULT_SORT.key;
  const direction = v.direction === "desc" ? "desc" : "asc";
  return { key, direction };
}

/**
 * Clicking a column header: the same column flips direction; a new column
 * starts ascending for name and kind, descending (biggest, newest first) for
 * size and date, as Finder does.
 */
export function toggleSort(current: SortOrder, key: SortKey): SortOrder {
  if (current.key === key) return { key, direction: current.direction === "asc" ? "desc" : "asc" };
  return { key, direction: key === "size" || key === "modified" ? "desc" : "asc" };
}

export function compareNames(a: string, b: string): number {
  return collator.compare(a, b);
}

/** Collator first, then code points, so names differing only in case still have a fixed order. */
function byName(a: FsEntry, b: FsEntry): number {
  return compareNames(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

function byKey(key: SortKey, a: FsEntry, b: FsEntry): number {
  switch (key) {
    case "name":
      return 0;
    case "size":
      // Folders have no meaningful size: they sort among themselves by name.
      return a.isDir && b.isDir ? 0 : a.size - b.size;
    case "modified":
      return a.mtime - b.mtime;
    case "kind":
      return compareNames(kindOf(a), kindOf(b));
  }
}

/** Folders first, then by the chosen column (ties by name, ascending). Returns a new array. */
export function sortEntries(entries: readonly FsEntry[], order: SortOrder = DEFAULT_SORT): FsEntry[] {
  const sign = order.direction === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const primary = byKey(order.key, a, b);
    if (primary !== 0) return primary * sign;
    return order.key === "name" ? byName(a, b) * sign : byName(a, b);
  });
}

/** Unix convention: names starting with "." are hidden. */
export function isHidden(entry: Pick<FsEntry, "name">): boolean {
  return entry.name.startsWith(".");
}

/** Hidden files dropped (unless shown) and the name filter applied (case-insensitive substring). */
export function visibleEntries(entries: readonly FsEntry[], showHidden: boolean, filter = ""): readonly FsEntry[] {
  const needle = filter.trim().toLowerCase();
  if (showHidden && !needle) return entries;
  return entries.filter((e) => (showHidden || !isHidden(e)) && (!needle || e.name.toLowerCase().includes(needle)));
}

/** path → entry, for actions on a selection (which is a set of paths). */
export function indexByPath(entries: readonly FsEntry[]): Map<string, FsEntry> {
  const map = new Map<string, FsEntry>();
  for (const entry of entries) map.set(entry.path, entry);
  return map;
}
