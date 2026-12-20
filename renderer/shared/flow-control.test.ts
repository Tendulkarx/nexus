import { describe, it, expect, vi } from "vitest";

import { AckBatcher, FlowController } from "./flow-control.js";

describe("FlowController", () => {
  it("pauses once above the high watermark and resumes below the low one", () => {
    const flow = new FlowController(100, 30);
    expect(flow.sent(60)).toBeNull();
    expect(flow.sent(40)).toBeNull(); // exactly at high: not above
    expect(flow.sent(1)).toBe("pause");
    expect(flow.isPaused).toBe(true);
    // Further output while paused (already in flight) doesn't signal again.
    expect(flow.sent(50)).toBeNull();
    expect(flow.pending).toBe(151);

    expect(flow.acked(100)).toBeNull(); // 51 left, still above low
    expect(flow.acked(30)).toBe("resume"); // 21 < 30
    expect(flow.isPaused).toBe(false);
    expect(flow.acked(5)).toBeNull();
  });

  it("never goes negative and ignores junk acks", () => {
    const flow = new FlowController(10, 5);
    flow.sent(4);
    expect(flow.acked(100)).toBeNull();
    expect(flow.pending).toBe(0);
    expect(flow.acked(-3)).toBeNull();
    expect(flow.acked(Number.NaN)).toBeNull();
    expect(flow.pending).toBe(0);
  });

  it("rejects a low watermark above the high one", () => {
    expect(() => new FlowController(5, 10)).toThrow();
  });
});

describe("AckBatcher", () => {
  function manualSchedule() {
    const queue: (() => void)[] = [];
    const schedule = (fn: () => void) => {
      queue.push(fn);
      return () => {
        const i = queue.indexOf(fn);
        if (i >= 0) queue.splice(i, 1);
      };
    };
    return {
      schedule,
      run: () => queue.splice(0).forEach((fn) => fn()),
      get size() {
        return queue.length;
      },
    };
  }

  it("reports immediately at the threshold", () => {
    const report = vi.fn();
    const s = manualSchedule();
    const batcher = new AckBatcher(100, report, s.schedule);
    batcher.add(60);
    expect(report).not.toHaveBeenCalled();
    batcher.add(50);
    expect(report).toHaveBeenCalledWith(110);
    // The pending idle flush was cancelled by the threshold flush.
    expect(s.size).toBe(0);
  });

  it("reports the remainder on the idle tick, once", () => {
    const report = vi.fn();
    const s = manualSchedule();
    const batcher = new AckBatcher(100, report, s.schedule);
    batcher.add(10);
    batcher.add(5);
    expect(s.size).toBe(1);
    s.run();
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(15);
  });

  it("stops reporting after dispose", () => {
    const report = vi.fn();
    const s = manualSchedule();
    const batcher = new AckBatcher(100, report, s.schedule);
    batcher.add(10);
    batcher.dispose();
    s.run();
    batcher.add(500);
    expect(report).not.toHaveBeenCalled();
  });
});
