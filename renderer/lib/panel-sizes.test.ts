import { describe, expect, it } from "vitest";

import { normalizePanelSizes, withPanelSize } from "./panel-sizes.js";

describe("normalizePanelSizes", () => {
  it("keeps only usable sizes", () => {
    expect(normalizePanelSizes({ terminal: 340, transfers: "tall", sidebar: Number.NaN, other: 5 })).toEqual({
      terminal: 340,
    });
    expect(normalizePanelSizes(null)).toEqual({});
  });

  it("never lets a stored size hide a panel", () => {
    expect(normalizePanelSizes({ terminal: 0, filesRatio: 1.4, localRatio: 0 })).toEqual({
      terminal: 60,
      filesRatio: 0.9,
      localRatio: 0.1,
    });
  });
});

describe("withPanelSize", () => {
  it("changes one size and keeps what another window stored", () => {
    const storedByOtherWindow = { sidebar: 300, transfers: 220 };
    expect(withPanelSize(storedByOtherWindow, "terminal", 180)).toEqual({ ...storedByOtherWindow, terminal: 180 });
    expect(withPanelSize(storedByOtherWindow, "transfers", null)).toEqual({ sidebar: 300 });
  });
});
