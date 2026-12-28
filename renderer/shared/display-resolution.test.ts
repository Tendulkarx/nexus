import { describe, expect, it } from "vitest";

import { DISPLAY_RESOLUTIONS, desktopSizeFor, isDisplayResolution, resolutionLabel } from "./display-resolution.js";

describe("desktopSizeFor", () => {
  it("follows the pane in points, whatever the display", () => {
    expect(desktopSizeFor("fit", { width: 1000, height: 701 }, 2)).toEqual({
      width: 1000,
      height: 701,
      scalePercent: 100,
    });
  });

  it("uses device pixels and a matching UI scale for Retina", () => {
    expect(desktopSizeFor("fit-retina", { width: 1000.5, height: 700.5 }, 2)).toEqual({
      width: 2000,
      height: 1401,
      scalePercent: 200,
    });
    expect(desktopSizeFor("fit-retina", { width: 1000, height: 700 }, 1)).toEqual(
      desktopSizeFor("fit", { width: 1000, height: 700 }, 1),
    );
  });

  it("only asks for sizes the protocol allows: even widths, 200 to 8192", () => {
    expect(desktopSizeFor("fit", { width: 1001.9, height: 700.9 }, 1)).toMatchObject({ width: 1000, height: 700 });
    expect(desktopSizeFor("fit", { width: 50, height: 0 }, 1)).toMatchObject({ width: 200, height: 200 });
    expect(desktopSizeFor("fit-retina", { width: 9000, height: 9000 }, 2)).toMatchObject({ width: 8192, height: 8192 });
  });

  it("keeps fixed sizes fixed", () => {
    for (const resolution of DISPLAY_RESOLUTIONS.filter((r) => !r.startsWith("fit"))) {
      const size = desktopSizeFor(resolution, { width: 10, height: 10 }, 2);
      expect(`${size.width}x${size.height}`).toBe(resolution);
      expect(size.scalePercent).toBe(100);
    }
  });
});

describe("resolution choices", () => {
  it("accepts only the listed ones", () => {
    expect(DISPLAY_RESOLUTIONS.every(isDisplayResolution)).toBe(true);
    for (const bad of ["multimon", "1234x567", "", null, 5, {}]) expect(isDisplayResolution(bad)).toBe(false);
  });

  it("labels them", () => {
    expect(resolutionLabel("fit")).toBe("Fit to window");
    expect(resolutionLabel("1920x1080")).toBe("1920 × 1080");
  });
});
