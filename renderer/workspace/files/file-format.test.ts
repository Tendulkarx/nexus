import { describe, it, expect } from "vitest";

import { extensionOf, formatBytes, formatDuration, formatModified, formatSpeed, kindOf } from "./file-format.js";

describe("formatBytes", () => {
  it("goes up to TB with sensible precision", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5.0 MB");
    expect(formatBytes(2.5 * 1024 ** 3)).toBe("2.50 GB");
    expect(formatBytes(1.1 * 1024 ** 4)).toBe("1.10 TB");
    expect(formatBytes(-1)).toBe("—");
    expect(formatSpeed(2048)).toBe("2.0 KB/s");
  });
});

describe("formatDuration", () => {
  it("rounds up and reads naturally", () => {
    expect(formatDuration(0.2)).toBe("1 s");
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(61)).toBe("2 min");
    expect(formatDuration(3600)).toBe("1 h");
    expect(formatDuration(3900)).toBe("1 h 5 min");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("formatModified", () => {
  const now = new Date(2026, 11, 19, 15, 30).getTime();

  it("says Today and Yesterday, then a short date", () => {
    expect(formatModified(new Date(2026, 11, 19, 9, 5).getTime(), now, "en-GB")).toBe("Today, 09:05");
    expect(formatModified(new Date(2026, 11, 18, 23, 59).getTime(), now, "en-GB")).toBe("Yesterday, 23:59");
    expect(formatModified(new Date(2026, 2, 12).getTime(), now, "en-GB")).toBe("12 Mar");
    expect(formatModified(new Date(2023, 2, 12).getTime(), now, "en-GB")).toBe("12 Mar 2023");
  });

  it("shows a dash when the server didn't say", () => {
    expect(formatModified(0, now)).toBe("—");
  });
});

describe("kindOf", () => {
  it("names folders, aliases, known and unknown types", () => {
    expect(kindOf({ name: "src", isDir: true })).toBe("Folder");
    expect(kindOf({ name: "link", isDir: false, symlink: true })).toBe("Alias");
    expect(kindOf({ name: "photo.JPG", isDir: false })).toBe("JPEG Image");
    expect(kindOf({ name: "data.xyz", isDir: false })).toBe("XYZ File");
    expect(kindOf({ name: ".bashrc", isDir: false })).toBe("Document");
    expect(extensionOf("archive.tar.gz")).toBe("gz");
  });
});
