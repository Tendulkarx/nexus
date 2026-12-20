import { describe, it, expect } from "vitest";

import {
  expandTilde,
  lastLocalFolder,
  lastRemoteFolder,
  parentPath,
  rememberLocalFolder,
  rememberRemoteFolder,
  resolveGoToPath,
  type KeyValueStorage,
} from "./last-folders.js";

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("last folders", () => {
  it("remembers the remote folder per profile and the local one globally", () => {
    const s = memoryStorage();
    rememberRemoteFolder("p1", "/var/www", s);
    rememberRemoteFolder("p2", "/etc", s);
    rememberLocalFolder("/Users/me/Desktop", s);
    expect(lastRemoteFolder("p1", s)).toBe("/var/www");
    expect(lastRemoteFolder("p2", s)).toBe("/etc");
    expect(lastLocalFolder(s)).toBe("/Users/me/Desktop");
  });

  it("forgets sessions without a profile and ignores junk", () => {
    const s = memoryStorage();
    rememberRemoteFolder(null, "/x", s);
    expect(s.data.size).toBe(0);
    expect(lastRemoteFolder(undefined, s)).toBeNull();
    s.data.set("nexus:files:lastRemoteFolder:p1", "relative/path");
    expect(lastRemoteFolder("p1", s)).toBeNull();
  });

  it("survives storage that throws", () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(() => rememberLocalFolder("/a", broken)).not.toThrow();
    expect(lastLocalFolder(broken)).toBeNull();
  });
});

describe("Go to Folder paths", () => {
  it("expands ~ and resolves relative paths and ..", () => {
    expect(expandTilde("~", "/home/u")).toBe("/home/u");
    expect(expandTilde("~/logs", "/home/u/")).toBe("/home/u/logs");
    expect(resolveGoToPath("/etc/nginx/", "/x", "/home/u")).toBe("/etc/nginx");
    expect(resolveGoToPath("../b", "/srv/a", "/home/u")).toBe("/srv/b");
    expect(resolveGoToPath("~/../other", "/", "/home/u")).toBe("/home/other");
    expect(resolveGoToPath("   ", "/", "/home/u")).toBeNull();
  });

  it("finds the parent folder", () => {
    expect(parentPath("/a/b/")).toBe("/a");
    expect(parentPath("/a")).toBe("/");
    expect(parentPath("/")).toBe("/");
  });
});
