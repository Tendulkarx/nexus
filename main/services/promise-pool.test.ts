import { describe, it, expect } from "vitest";

import { createLimiter } from "./promise-pool.js";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createLimiter", () => {
  it("runs at most `limit` tasks at once, in FIFO order", async () => {
    const limit = createLimiter(2);
    const gates = [deferred<number>(), deferred<number>(), deferred<number>(), deferred<number>()];
    const started: number[] = [];
    const results = gates.map((g, i) =>
      limit(() => {
        started.push(i);
        return g.promise;
      }),
    );

    await tick();
    expect(started).toEqual([0, 1]);
    gates[1].resolve(1);
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[0].resolve(0);
    gates[2].resolve(2);
    await tick();
    expect(started).toEqual([0, 1, 2, 3]);
    gates[3].resolve(3);
    await expect(Promise.all(results)).resolves.toEqual([0, 1, 2, 3]);
  });

  it("frees the slot when a task rejects or throws synchronously", async () => {
    const limit = createLimiter(1);
    const failed = limit(() => Promise.reject(new Error("nope")));
    const threw = limit(() => {
      throw new Error("sync");
    });
    const ok = limit(async () => "ok");
    await expect(failed).rejects.toThrow("nope");
    await expect(threw).rejects.toThrow("sync");
    await expect(ok).resolves.toBe("ok");
  });

  it("rejects a nonsense limit", () => {
    expect(() => createLimiter(0)).toThrow();
  });
});
