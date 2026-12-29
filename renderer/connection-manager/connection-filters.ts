/**
 * The connection list's filters (search text, the Show menu, tag chips) and
 * which empty state to show when nothing matches. Pure, so it's unit tested.
 */
import type { ConnectionProfileDTO, Folder, Protocol } from "@shared/ipc-contract";
import { PROTOCOL_ORDER, protocolLabel } from "@shared/protocols";
import { matchesTagFilter } from "./tag-filter";

/** One entry of the Show menu. */
export type ShowItem =
  | { kind: "all" }
  | { kind: "recent" }
  | { kind: "favorites" }
  | { kind: "ungrouped" }
  | { kind: "folder"; folder: Folder }
  | { kind: "protocol"; protocol: Protocol };

export const SHOW_ALL: ShowItem = { kind: "all" };

export function showItemKey(item: ShowItem): string {
  switch (item.kind) {
    case "all":
      return "all";
    case "recent":
      return "recent";
    case "favorites":
      return "favorites";
    case "ungrouped":
      return "ungrouped";
    case "folder":
      return `folder:${item.folder.id}`;
    case "protocol":
      return `protocol:${item.protocol}`;
  }
}

export function showItemTitle(item: ShowItem): string {
  switch (item.kind) {
    case "all":
      return "All Connections";
    case "recent":
      return "Recent";
    case "favorites":
      return "Favorites";
    case "ungrouped":
      return "Ungrouped";
    case "folder":
      return item.folder.name;
    case "protocol":
      return protocolLabel(item.protocol);
  }
}

export function matchesShowItem(
  profile: ConnectionProfileDTO,
  item: ShowItem,
  favorites: readonly string[] = [],
  folderIds: ReadonlySet<string> = new Set(),
): boolean {
  switch (item.kind) {
    case "all":
      return true;
    case "recent":
      return profile.lastConnectedAt != null;
    case "favorites":
      return favorites.includes(profile.id);
    case "ungrouped":
      return !profile.folderId || !folderIds.has(profile.folderId);
    case "folder":
      return profile.folderId === item.folder.id;
    case "protocol":
      return profile.protocol === item.protocol;
  }
}

/** The Show menu's entries: All, Recent (if any), each folder, each protocol in use. */
export function showItems(profiles: ConnectionProfileDTO[], folders: Folder[]): ShowItem[] {
  return [
    SHOW_ALL,
    { kind: "favorites" },
    { kind: "recent" },
    ...folders.map((folder): ShowItem => ({ kind: "folder", folder })),
    { kind: "ungrouped" },
    ...PROTOCOL_ORDER.filter((protocol) => profiles.some((p) => p.protocol === protocol)).map((protocol): ShowItem => ({
      kind: "protocol",
      protocol,
    })),
  ];
}

export interface ConnectionFilters {
  search: string;
  show: ShowItem;
  tags: string[];
}

export function matchesSearch(profile: ConnectionProfileDTO, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [profile.name, profile.host, profile.username, ...profile.tags].some((v) => v.toLowerCase().includes(q));
}

/** Profiles passing every filter; Recent is sorted newest first. */
export function filterProfiles(
  profiles: ConnectionProfileDTO[],
  filters: ConnectionFilters,
  favorites: readonly string[] = [],
  folderIds: ReadonlySet<string> = new Set(),
): ConnectionProfileDTO[] {
  const matching = profiles.filter(
    (p) =>
      matchesSearch(p, filters.search) &&
      matchesShowItem(p, filters.show, favorites, folderIds) &&
      matchesTagFilter(p.tags, filters.tags),
  );
  return filters.show.kind === "recent"
    ? [...matching].sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))
    : matching;
}

export function hasActiveFilters(filters: ConnectionFilters): boolean {
  return filters.search.trim() !== "" || filters.show.kind !== "all" || filters.tags.length > 0;
}

/**
 * What an empty list means: no connections at all (offer to add one), or
 * filters that hide them all (offer to clear the filters).
 */
export function emptyListKind(
  totalProfiles: number,
  filters: ConnectionFilters,
): "no-connections" | "no-search-match" | "no-filter-match" {
  if (totalProfiles === 0) return "no-connections";
  if (filters.show.kind === "all" && filters.tags.length === 0) return "no-search-match";
  return "no-filter-match";
}

/** A Show selection that no longer exists (its folder was deleted) falls back to All. */
export function resolveShowItem(current: ShowItem, items: ShowItem[]): ShowItem {
  const key = showItemKey(current);
  return items.find((i) => showItemKey(i) === key) ?? SHOW_ALL;
}
