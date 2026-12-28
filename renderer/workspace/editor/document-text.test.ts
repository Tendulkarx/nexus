import { describe, expect, it } from "vitest";

import { baseName, detectLineEnding, locateLine, normalizeRemotePath } from "./document-text";

describe("detectLineEnding", () => {
  it("tells LF, CRLF and mixed files apart", () => {
    expect(detectLineEnding("a\nb")).toBe("\n");
    expect(detectLineEnding("a\r\nb\r\n")).toBe("\r\n");
    expect(detectLineEnding("a\r\nb\n")).toBe("mixed");
    expect(detectLineEnding("a\rb")).toBe("mixed");
  });
});

describe("locateLine", () => {
  const lines = ["listen 80;", "  root /srv;", "", "  root /srv;", "end"];
  const find = (line: number, snippet?: string) => locateLine(lines.length, (n) => lines[n - 1]!, line, snippet);

  it("goes to the match's line when it still has the matching text", () => {
    expect(find(4, "root /srv;")).toBe(4);
  });
  it("finds the nearest line with the text when lines have moved", () => {
    expect(find(5, "root /srv;")).toBe(4);
    expect(find(1, "end")).toBe(5);
  });
  it("stays inside the document when the text is gone", () => {
    expect(find(3, "nothing")).toBe(3);
    expect(find(99, "nothing")).toBe(5);
    expect(find(0)).toBe(1);
  });
  it("matches long lines on the part the search returned", () => {
    const long = "x".repeat(400);
    expect(locateLine(2, (n) => (n === 2 ? long : ""), 1, long.slice(0, 300))).toBe(2);
  });
});

describe("remote paths", () => {
  it("gives one file one spelling", () => {
    expect(normalizeRemotePath("//etc/./nginx//a.conf")).toBe("/etc/nginx/a.conf");
    expect(normalizeRemotePath("/etc/../x")).toBe("/etc/../x");
    expect(baseName("/etc/a.conf")).toBe("a.conf");
  });
});
