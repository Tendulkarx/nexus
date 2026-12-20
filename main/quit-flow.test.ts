import { describe, it, expect, vi } from "vitest";

import { quitWarning, settleWithin } from "./quit-flow.js";

describe("quitWarning", () => {
  it("describes open sessions and running transfers", () => {
    expect(quitWarning(2, 1)).toBe("2 sessions are open and 1 transfer is running.");
    expect(quitWarning(1, 0)).toBe("1 session is open.");
    expect(quitWarning(0, 3)).toBe("3 transfers are running.");
  });

  it("is null when there's nothing to lose", () => {
    expect(quitWarning(0, 0)).toBeNull();
  });
});

describe("settleWithin", () => {
  it("returns the result when the work finishes in time", async () => {
    expect(await settleWithin(Promise.resolve("done"), 1000)).toBe("done");
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const pending = settleWithin(new Promise(() => undefined), 3000);
    vi.advanceTimersByTime(3000);
    expect(await pending).toBe("timeout");
    vi.useRealTimers();
  });

  it("doesn't reject when the work fails", async () => {
    expect(await settleWithin(Promise.reject(new Error("boom")), 1000)).toBe("failed");
  });
});
