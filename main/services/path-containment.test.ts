import * as path from "path";

import { describe, expect, it } from "vitest";

import { createLimiter, mapLimit, Mutex } from "./concurrency.js";
import { isSafeEntryName, isSafeRelPath, resolveLocalInside, resolveRemoteInside } from "./path-containment.js";

describe("path containment", () => {
  it.each(["..", ".", "", "a/b", "a\\b", "a\0b", "../x"])("rejects the entry name %j", (name) => {
    expect(isSafeEntryName(name)).toBe(false);
  });

  it("accepts ordinary names, including dotfiles and names with dots", () => {
    expect(isSafeEntryName(".bashrc")).toBe(true);
    expect(isSafeEntryName("a..b.txt")).toBe(true);
  });

  it("validates relative paths segment by segment", () => {
    expect(isSafeRelPath("sub/dir/file.txt")).toBe(true);
    expect(isSafeRelPath("sub/../../etc/passwd")).toBe(false);
    expect(isSafeRelPath("/etc/passwd")).toBe(false);
    expect(isSafeRelPath("a//b")).toBe(false);
  });

  it("keeps local paths inside the root", () => {
    expect(resolveLocalInside("/Users/me/site", "a/b.txt")).toBe(path.resolve("/Users/me/site/a/b.txt"));
    expect(() => resolveLocalInside("/Users/me/site", "../.ssh/id_rsa")).toThrow(/unsafe/);
    expect(() => resolveLocalInside("/Users/me/site", "..\\x")).toThrow();
  });

  it("keeps remote paths inside the root", () => {
    expect(resolveRemoteInside("/var/www", "a/b.txt")).toBe("/var/www/a/b.txt");
    expect(resolveRemoteInside("/", "etc/x")).toBe("/etc/x");
    expect(() => resolveRemoteInside("/var/www", "../../root/.ssh")).toThrow();
  });
});

describe("concurrency helpers", () => {
  it("mapLimit never exceeds its limit and keeps result order", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 0], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
  });

  it("createLimiter runs tasks FIFO under the limit", async () => {
    const limit = createLimiter(1);
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((n) => limit(async () => void order.push(n))));
    expect(order).toEqual([1, 2, 3]);
  });

  it("Mutex skips a waiter whose signal aborts, without breaking the queue", async () => {
    const mutex = new Mutex();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = mutex.run(() => new Promise<void>((r) => (releaseFirst = () => (order.push("a"), r()))));
    const controller = new AbortController();
    const second = mutex.run(
      async () => void order.push("b"),
      controller.signal,
      () => new Error("gave up"),
    );
    const third = mutex.run(async () => void order.push("c"));
    controller.abort();
    await expect(second).rejects.toThrow("gave up");
    releaseFirst();
    await Promise.all([first, third]);
    expect(order).toEqual(["a", "c"]);
  });
});
