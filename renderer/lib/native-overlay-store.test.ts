import { describe, expect, it } from "vitest";

import { acquireNativeOverlay, getNativeOverlayCount } from "./native-overlay-store";

describe("native overlay count", () => {
  it("counts each open overlay and ignores a repeated release", () => {
    const start = getNativeOverlayCount();
    const releaseA = acquireNativeOverlay();
    const releaseB = acquireNativeOverlay();
    expect(getNativeOverlayCount()).toBe(start + 2);
    releaseA();
    releaseA();
    expect(getNativeOverlayCount()).toBe(start + 1);
    releaseB();
    expect(getNativeOverlayCount()).toBe(start);
  });
});
