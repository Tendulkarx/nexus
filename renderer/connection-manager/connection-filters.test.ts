import { describe, it, expect } from "vitest";

import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import {
  SHOW_ALL,
  emptyListKind,
  filterProfiles,
  hasActiveFilters,
  resolveShowItem,
  showItems,
  showItemKey,
} from "./connection-filters.js";

function profile(patch: Partial<ConnectionProfileDTO>): ConnectionProfileDTO {
  return {
    id: patch.name ?? "x",
    name: "x",
    protocol: "ssh",
    host: "h",
    port: 22,
    username: "u",
    authType: "password",
    tags: [],
    hasSecret: false,
    ...patch,
  };
}

const web = profile({ name: "web-1", host: "10.0.0.1", tags: ["prod"], folderId: "f1", lastConnectedAt: 10 });
const db = profile({ name: "db", host: "db.internal", protocol: "sftp", tags: ["staging"], lastConnectedAt: 20 });
const win = profile({ name: "win", protocol: "rdp" });
const all = [web, db, win];
const folders = [{ id: "f1", name: "Prod" }];
const none = { search: "", show: SHOW_ALL, tags: [] as string[] };

describe("showItems", () => {
  it("lists All, Recent, folders, then protocols in use", () => {
    expect(showItems(all, folders).map(showItemKey)).toEqual([
      "all",
      "favorites",
      "recent",
      "folder:f1",
      "ungrouped",
      "protocol:sftp",
      "protocol:ssh",
      "protocol:rdp",
    ]);
  });

  it("falls back to All when the selected folder is gone", () => {
    expect(resolveShowItem({ kind: "folder", folder: { id: "gone", name: "Gone" } }, showItems(all, folders))).toBe(
      SHOW_ALL,
    );
  });
});

describe("filterProfiles", () => {
  it("combines search, Show and tags", () => {
    expect(filterProfiles(all, { ...none, search: "DB" })).toEqual([db]);
    expect(filterProfiles(all, { ...none, show: { kind: "protocol", protocol: "rdp" } })).toEqual([win]);
    expect(filterProfiles(all, { ...none, tags: ["prod"] })).toEqual([web]);
    expect(filterProfiles(all, { ...none, search: "web", tags: ["staging"] })).toEqual([]);
  });

  it("sorts Recent newest first and leaves out never-connected profiles", () => {
    expect(filterProfiles(all, { ...none, show: { kind: "recent" } })).toEqual([db, web]);
  });

  it("filters favorites, orphaned folders, and tags in search", () => {
    const ids = new Set(["f1"]);
    expect(filterProfiles(all, { ...none, show: { kind: "favorites" } }, [web.id], ids)).toEqual([web]);
    expect(filterProfiles(all, { ...none, show: { kind: "ungrouped" } }, [], ids)).toEqual([db, win]);
    expect(filterProfiles(all, { ...none, search: "PROD" })).toEqual([web]);
    expect(
      filterProfiles([profile({ folderId: "gone" })], { ...none, show: { kind: "ungrouped" } }, [], ids),
    ).toHaveLength(1);
  });
});

describe("empty list", () => {
  it("offers to add a connection only when there are none", () => {
    expect(emptyListKind(0, none)).toBe("no-connections");
  });

  it("says the search found nothing", () => {
    expect(emptyListKind(3, { ...none, search: "zzz" })).toBe("no-search-match");
  });

  it("says the filters hide everything when a tag or Show filter is on", () => {
    expect(emptyListKind(3, { ...none, tags: ["prod"] })).toBe("no-filter-match");
    expect(emptyListKind(3, { ...none, show: { kind: "recent" } })).toBe("no-filter-match");
  });

  it("knows when any filter is on", () => {
    expect(hasActiveFilters(none)).toBe(false);
    expect(hasActiveFilters({ ...none, tags: ["a"] })).toBe(true);
  });
});
