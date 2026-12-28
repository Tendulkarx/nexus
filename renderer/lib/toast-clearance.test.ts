import { describe, expect, it } from "vitest";

import { toastBottom, toastVariables } from "./toast-clearance.js";

describe("toastBottom", () => {
  it("starts above a terminal bar near the bottom of the window", () => {
    expect(toastBottom(800, { top: 740, bottom: 774 })).toBe(68);
    expect(toastBottom(700, { top: 480, bottom: 580 })).toBe(228);
    expect(toastBottom(420, { top: 310, bottom: 344 })).toBe(118);
  });

  it("stays at the bottom when there's room under the bar", () => {
    expect(toastBottom(800, { top: 500, bottom: 534 })).toBeNull();
  });

  it("goes under the bar at the smallest window sizes, where compact notifications fit, not over the files", () => {
    expect(toastBottom(520, { top: 324, bottom: 358 })).toBeNull();
    expect(toastBottom(420, { top: 260, bottom: 294 })).toBeNull();
  });
});

describe("toastVariables", () => {
  it("lets Transfers make room when notifications sit in the corner over it", () => {
    expect(toastVariables(520, { top: 324, bottom: 358 })).toEqual({ "--toast-bottom": null, "--toast-aside": null });
  });

  it("leaves Transfers at full width when they are raised above the terminal bar", () => {
    expect(toastVariables(800, { top: 740, bottom: 774 })).toEqual({
      "--toast-bottom": "68px",
      "--toast-aside": "0px",
    });
  });
});
