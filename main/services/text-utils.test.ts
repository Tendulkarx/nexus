import { describe, it, expect } from "vitest";

import { isBinaryContent, isUtf8, looksLikeTextByName, toTextPreview } from "./text-utils.js";

describe("isBinaryContent", () => {
  it("treats a buffer with a NUL byte as binary", () => {
    expect(isBinaryContent(Buffer.from([0x68, 0x69, 0x00, 0x21]))).toBe(true);
  });

  it("treats plain UTF-8 text as not binary", () => {
    expect(isBinaryContent(Buffer.from("hello, world\nsecond line\n", "utf-8"))).toBe(false);
  });

  it("treats an empty buffer as not binary", () => {
    expect(isBinaryContent(Buffer.alloc(0))).toBe(false);
  });

  it("treats a compiled binary's opening bytes (which include a NUL) as binary", () => {
    expect(isBinaryContent(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00, 0x01, 0x00]))).toBe(true);
  });
});

describe("toTextPreview", () => {
  it("refuses bytes that are not valid UTF-8 instead of corrupting an encoding", () => {
    const preview = toTextPreview(Buffer.from([0xff, 0xfe, 0xfd]));
    expect(preview.isBinary).toBe(true);
    expect(preview.text).toBe("");
  });

  it("recognizes valid UTF-8 text", () => {
    expect(isUtf8(Buffer.from("héllo\n", "utf-8"))).toBe(true);
  });

  it("trims a partial multibyte character at a preview boundary", () => {
    const buffer = Buffer.alloc(256 * 1024);
    buffer.fill(0x61);
    const emoji = Buffer.from("😀");
    emoji.copy(buffer, buffer.length - 2);
    const preview = toTextPreview(buffer);
    expect(preview.isBinary).toBe(false);
    expect(preview.text.endsWith("😀")).toBe(false);
  });
});

describe("looksLikeTextByName", () => {
  it.each(["notes.txt", "README.md", "config.YML", "src/index.ts", "app.tsx", "styles.CSS"])(
    "accepts %s",
    (name) => {
      expect(looksLikeTextByName(name)).toBe(true);
    },
  );

  it.each(["Dockerfile", "Makefile", ".gitignore", ".editorconfig"])(
    "accepts extensionless config file %s",
    (name) => {
      expect(looksLikeTextByName(name)).toBe(true);
    },
  );

  it.each(["photo.png", "archive.zip", "binary.exe", "video.mp4"])("rejects %s", (name) => {
    expect(looksLikeTextByName(name)).toBe(false);
  });

  it("rejects a name with no extension that isn't a known config file", () => {
    expect(looksLikeTextByName("some-random-file")).toBe(false);
  });
});
