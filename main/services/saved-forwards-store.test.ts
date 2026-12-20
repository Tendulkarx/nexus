import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let userDataDir: string;
vi.mock("electron", () => ({ app: { getPath: () => userDataDir, on: vi.fn() } }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { DataStore } from "./data-store.js";
import { autoStartSavedForwards, coerceSavedForwardRule, SavedForwardsStore } from "./saved-forwards-store.js";

import type { PortForwardRule, SavedForwardRule, SessionInfo } from "@shared/ipc-contract";

beforeEach(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-saved-forwards-"));
});
afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

const local = {
  id: "",
  profileId: "p1",
  type: "local",
  srcPort: 8080,
  dstHost: "db.internal",
  dstPort: 5432,
  autoStart: true,
};

describe("coerceSavedForwardRule", () => {
  it("accepts a local rule and defaults the listen address to 127.0.0.1", () => {
    expect(coerceSavedForwardRule(local)).toEqual({
      id: "",
      profileId: "p1",
      type: "local",
      srcHost: "127.0.0.1",
      srcPort: 8080,
      dstHost: "db.internal",
      dstPort: 5432,
      autoStart: true,
      label: null,
    });
  });

  it("drops the destination of a dynamic rule and cleans the label", () => {
    expect(coerceSavedForwardRule({ ...local, type: "dynamic", label: "  SOCKS\n proxy " })).toMatchObject({
      dstHost: null,
      dstPort: null,
      label: "SOCKS proxy",
    });
  });

  it("rejects bad types, ports and hosts", () => {
    expect(() => coerceSavedForwardRule({ ...local, type: "udp" })).toThrow(/type/);
    expect(() => coerceSavedForwardRule({ ...local, srcPort: 0 })).toThrow(/srcPort/);
    expect(() => coerceSavedForwardRule({ ...local, srcPort: 65_536 })).toThrow(/srcPort/);
    expect(() => coerceSavedForwardRule({ ...local, dstPort: 1.5 })).toThrow(/dstPort/);
    expect(() => coerceSavedForwardRule({ ...local, dstPort: undefined })).toThrow(/dstPort/);
    expect(() => coerceSavedForwardRule({ ...local, dstHost: "a b" })).toThrow(/dstHost/);
    expect(() => coerceSavedForwardRule({ ...local, dstHost: "" })).toThrow(/dstHost/);
    expect(() => coerceSavedForwardRule({ ...local, srcHost: "x\u0000" })).toThrow(/srcHost/);
    expect(() => coerceSavedForwardRule({ ...local, profileId: "" })).toThrow(/profileId/);
    expect(() => coerceSavedForwardRule(null)).toThrow(/object/);
  });
});

describe("SavedForwardsStore", () => {
  it("adds, lists per profile, updates, deletes, and survives a reload from disk", async () => {
    const store = new SavedForwardsStore(new DataStore("saved-forwards.json", { version: 1 as const, rules: [] }));
    const a = await store.save(coerceSavedForwardRule(local));
    const b = await store.save(coerceSavedForwardRule({ ...local, profileId: "p2", srcPort: 9000 }));
    expect(a.id).not.toBe("");
    expect((await store.list("p1")).map((r) => r.id)).toEqual([a.id]);

    await store.save({ ...a, autoStart: false });
    const reloaded = new SavedForwardsStore(new DataStore("saved-forwards.json", { version: 1 as const, rules: [] }));
    expect(await reloaded.list("p1")).toEqual([{ ...a, autoStart: false }]);

    await expect(store.save({ ...a, profileId: "p2" })).rejects.toThrow(/another connection/);
    await expect(store.save({ ...a, id: "missing" })).rejects.toThrow(/no longer exists/);

    await store.delete(a.id);
    expect(await store.list("p1")).toEqual([]);
    expect(await store.deleteForProfile("p2")).toBe(1);
    expect(await store.list("p2")).toEqual([]);
    expect(b.profileId).toBe("p2");
  });
});

describe("autoStartSavedForwards", () => {
  const info = { sessionId: "s1", profileId: "p1", protocol: "ssh" } as SessionInfo;
  const rule = (overrides: Partial<SavedForwardRule>): SavedForwardRule => ({
    id: "r",
    profileId: "p1",
    type: "local",
    srcHost: "127.0.0.1",
    srcPort: 1,
    dstHost: "h",
    dstPort: 2,
    autoStart: true,
    ...overrides,
  });

  it("starts only autoStart rules, keeps going after one fails, and never throws", async () => {
    const store = {
      list: vi.fn(async () => [
        rule({ id: "a", srcPort: 1001 }),
        rule({ id: "b", srcPort: 1002, autoStart: false }),
        rule({ id: "c", type: "dynamic", srcPort: 1003, dstHost: null, dstPort: null }),
        rule({ id: "d", srcPort: 1004 }),
      ]),
    };
    const starter = {
      start: vi.fn(async (req: { srcPort: number }) => {
        if (req.srcPort === 1001) throw new Error("boom");
        return { state: req.srcPort === 1003 ? "error" : "listening", srcPort: req.srcPort } as PortForwardRule;
      }),
    };
    const started = await autoStartSavedForwards(info, starter, store);
    expect(starter.start.mock.calls.map((c) => c[0].srcPort)).toEqual([1001, 1003, 1004]);
    expect(starter.start).toHaveBeenCalledWith(
      { sessionId: "s1", type: "dynamic", srcHost: "127.0.0.1", srcPort: 1003, dstHost: undefined, dstPort: undefined },
      { keepOnError: true },
    );
    expect(started.map((r) => r.state)).toEqual(["error", "listening"]);
  });

  it("does nothing for an unsaved (quick connect) session or a non-SSH protocol", async () => {
    const store = { list: vi.fn(async () => [rule({})]) };
    const starter = { start: vi.fn() };
    await autoStartSavedForwards({ ...info, profileId: null }, starter, store);
    await autoStartSavedForwards({ ...info, protocol: "mosh" }, starter, store);
    expect(store.list).not.toHaveBeenCalled();
    expect(starter.start).not.toHaveBeenCalled();
  });
});
