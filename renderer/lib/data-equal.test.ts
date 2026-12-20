import { describe, it, expect } from "vitest";

import { DEFAULT_PREFERENCES } from "@shared/preferences";

import { dataEqual } from "./data-equal.js";

describe("dataEqual", () => {
  it("treats a fresh copy of the same preferences as equal", () => {
    const copy = JSON.parse(JSON.stringify(DEFAULT_PREFERENCES));
    expect(dataEqual(DEFAULT_PREFERENCES, copy)).toBe(true);
    expect(dataEqual(DEFAULT_PREFERENCES.highlight, copy.highlight)).toBe(true);
  });

  it("notices a changed leaf, a missing key and array length", () => {
    expect(dataEqual({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
    expect(dataEqual({ a: 1, b: undefined }, { a: 1, c: undefined })).toBe(false);
    expect(dataEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(dataEqual([1], { 0: 1 })).toBe(false);
    expect(dataEqual(null, {})).toBe(false);
    expect(dataEqual(Number.NaN, Number.NaN)).toBe(true);
  });
});
