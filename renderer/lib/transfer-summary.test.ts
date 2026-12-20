import { describe, it, expect } from "vitest";

import { addSummaries, formatTransferSummary, summariseTransfers, transferPercent } from "./transfer-summary.js";

describe("summariseTransfers", () => {
  it("counts queued and running transfers and their bytes, ignoring finished ones", () => {
    const summary = summariseTransfers([
      { status: "active", transferred: 50, total: 100 },
      { status: "queued", transferred: 0, total: 100 },
      { status: "done", transferred: 100, total: 100 },
      { status: "error", transferred: 10, total: 100 },
      { status: "canceled", transferred: 10, total: 100 },
    ]);
    expect(summary).toEqual({ count: 2, transferred: 50, total: 200 });
  });

  it("leaves unknown sizes out of the progress and caps overshoot", () => {
    expect(
      summariseTransfers([
        { status: "active", transferred: 500, total: 0 },
        { status: "active", transferred: 150, total: 100 },
      ]),
    ).toEqual({ count: 2, transferred: 100, total: 100 });
  });
});

describe("formatTransferSummary", () => {
  it("is quiet when nothing is moving", () => {
    expect(formatTransferSummary(summariseTransfers([]))).toBeNull();
  });

  it("shows the count and overall percent", () => {
    expect(formatTransferSummary({ count: 2, transferred: 90, total: 200 })).toBe("2 transfers · 45%");
    expect(formatTransferSummary({ count: 1, transferred: 0, total: 0 })).toBe("1 transfer");
  });

  it("adds sessions together", () => {
    const total = addSummaries([
      { count: 1, transferred: 10, total: 100 },
      { count: 2, transferred: 40, total: 100 },
    ]);
    expect(total).toEqual({ count: 3, transferred: 50, total: 200 });
    expect(transferPercent(total)).toBe(25);
  });
});
