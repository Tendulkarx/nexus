import { describe, it, expect } from "vitest";

import { nextThemeSource, themeToggleLabel } from "./native-theme.js";

describe("theme toggle", () => {
  it("cycles System → Light → Dark → System", () => {
    expect(nextThemeSource("system")).toBe("light");
    expect(nextThemeSource("light")).toBe("dark");
    expect(nextThemeSource("dark")).toBe("system");
  });

  it("names the current mode and the next one", () => {
    expect(themeToggleLabel("system")).toBe("Appearance follows macOS. Click for Light.");
    expect(themeToggleLabel("dark")).toBe("Appearance: Dark. Click for System.");
  });
});
