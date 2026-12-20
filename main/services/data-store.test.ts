import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let userDataDir: string;

vi.mock("electron", () => ({
  app: { getPath: () => userDataDir, on: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
}));

type Mod = typeof import("./data-store.js");
let mod: Mod;
const recoveries: unknown[] = [];

beforeEach(async () => {
  vi.resetModules();
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-data-store-"));
  mod = await import("./data-store.js");
  recoveries.length = 0;
  mod.setDataStoreRecoveryHandler((r) => recoveries.push(r));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(userDataDir, { recursive: true, force: true });
});

const file = (name: string) => path.join(userDataDir, name);

describe("DataStore", () => {
  it("returns a copy of the defaults when the file doesn't exist, and doesn't share them between stores", async () => {
    const defaults = { items: [] as string[] };
    const a = new mod.DataStore("a.json", defaults);
    const data = await a.load();
    data.items.push("x");
    expect(defaults.items).toEqual([]);
    expect(a.recovered).toBeNull();
  });

  it("writes atomically: the file holds the data and no temp files are left behind", async () => {
    const store = new mod.DataStore("conn.json", { n: 0 });
    await store.save({ n: 1 });
    expect(JSON.parse(await fs.readFile(file("conn.json"), "utf-8"))).toEqual({ n: 1 });
    expect(await fs.readdir(userDataDir)).toEqual(["conn.json"]);
  });

  it("serialises writes and coalesces saves made while one is in flight into the latest data", async () => {
    const store = new mod.DataStore("conn.json", { n: 0 });
    const saves = [];
    for (let n = 1; n <= 20; n++) saves.push(store.save({ n }));
    await Promise.all(saves);
    expect(JSON.parse(await fs.readFile(file("conn.json"), "utf-8"))).toEqual({ n: 20 });
    expect((await fs.readdir(userDataDir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("moves a corrupt file aside, starts from defaults, reports the recovery once and never overwrites the bad file", async () => {
    await fs.writeFile(file("connections.json"), '{"profiles": [ {"id": "a"', "utf-8");
    const store = new mod.DataStore("connections.json", { profiles: [] as unknown[] });

    expect(await store.load()).toEqual({ profiles: [] });
    expect(store.recovered).not.toBeNull();
    expect(recoveries).toHaveLength(1);

    const files = await fs.readdir(userDataDir);
    const backup = files.find((f) => /^connections\.corrupt-.*\.json$/.test(f));
    expect(backup).toBeDefined();
    expect(await fs.readFile(file(backup!), "utf-8")).toBe('{"profiles": [ {"id": "a"');
    expect(store.recovered?.backupPath).toBe(file(backup!));

    await store.save({ profiles: [{ id: "new" }] });
    expect(await fs.readFile(file(backup!), "utf-8")).toBe('{"profiles": [ {"id": "a"');
    expect(mod.getDataStoreRecoveries()).toHaveLength(1);
  });

  it("treats a file of the wrong shape (e.g. an array where an object belongs) as corrupt", async () => {
    await fs.writeFile(file("known-hosts.json"), "[1,2,3]", "utf-8");
    const store = new mod.DataStore<Record<string, string>>("known-hosts.json", {});
    expect(await store.load()).toEqual({});
    expect(store.recovered?.reason).toBe("unexpected contents");
  });

  it("refuses to write over a file it couldn't read", async () => {
    await fs.mkdir(file("weird.json")); // reading a directory fails with EISDIR
    const store = new mod.DataStore("weird.json", { n: 0 });
    await store.load();
    await expect(store.save({ n: 1 })).rejects.toThrow(/Not saving weird\.json/);
  });

  it("shares one read between concurrent first loads", async () => {
    await fs.writeFile(file("s.json"), '{"n": 5}', "utf-8");
    const store = new mod.DataStore("s.json", { n: 0 });
    const [a, b] = await Promise.all([store.load(), store.load()]);
    expect(a).toBe(b);
  });

  it("batches high-frequency saves into one write after batchMs, compact JSON", async () => {
    vi.useFakeTimers();
    const store = new mod.DataStore("recent.json", { list: [] as number[] }, { batchMs: 250, pretty: false });
    for (let i = 0; i < 10; i++) await store.save({ list: [i] });
    await expect(fs.readFile(file("recent.json"), "utf-8")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    await store.flush();
    expect(await fs.readFile(file("recent.json"), "utf-8")).toBe('{"list":[9]}');
  });

  it("flushAllDataStores writes batched data that hasn't been written yet", async () => {
    const store = new mod.DataStore("log.json", [] as number[], { batchMs: 60_000, pretty: false });
    await store.save([1, 2, 3]);
    await mod.flushAllDataStores();
    expect(await fs.readFile(file("log.json"), "utf-8")).toBe("[1,2,3]");
  });

  it("flushAllDataStoresSync writes batched data synchronously (quit)", async () => {
    const store = new mod.DataStore("log.json", [] as number[], { batchMs: 60_000, pretty: false });
    await store.save([4]);
    mod.flushAllDataStoresSync();
    expect(await fs.readFile(file("log.json"), "utf-8")).toBe("[4]");
  });

  it("names backups <name>.corrupt-<timestamp>.json in the same folder", () => {
    expect(mod.corruptBackupPath("/x/connections.json", new Date("2026-12-19T10:15:00.000Z"))).toBe(
      "/x/connections.corrupt-2026-12-19T10-15-00-000Z.json",
    );
  });
});

describe("data store recovery notice", () => {
  it("names the file and where the backup went", async () => {
    const { describeRecoveries } = await import("./data-store-recovery-notice.js");
    const text = describeRecoveries([
      {
        filename: "connections.json",
        filePath: "/u/connections.json",
        backupPath: "/u/connections.corrupt-1.json",
        reason: "x",
        at: 0,
      },
    ]);
    expect(text).toContain("connections.json");
    expect(text).toContain("/u/connections.corrupt-1.json");
  });
});
