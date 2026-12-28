import { describe, it, expect, vi } from "vitest";

import { confirmLoss, quitWarning, settleWithin, unsavedWarning } from "./quit-flow.js";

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

describe("unsavedWarning", () => {
  it("counts files with unsaved changes, and is null without any", () => {
    expect(unsavedWarning(1)).toBe("1 file has changes that aren't saved to the server.");
    expect(unsavedWarning(3)).toBe("3 files have changes that aren't saved to the server.");
    expect(unsavedWarning(0)).toBeNull();
  });
});

describe("confirmLoss", () => {
  it("asks again, about what's there now, until what was seen can be committed", async () => {
    let count = 1;
    const asked: [number, boolean][] = [];
    const confirmed = await confirmLoss({
      look: () => count,
      ask: async (seen, again) => {
        asked.push([seen, again]);
        if (!again) count = 2;
        return true;
      },
      commit: (seen) => seen === count,
    });
    expect(confirmed).toBe(true);
    expect(asked).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it("commits nothing when the answer is no", async () => {
    const commit = vi.fn(() => true);
    expect(await confirmLoss({ look: () => 1, ask: async () => false, commit })).toBe(false);
    expect(commit).not.toHaveBeenCalled();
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
