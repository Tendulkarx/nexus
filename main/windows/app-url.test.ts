import { pathToFileURL } from "url";

import { describe, it, expect } from "vitest";

import { isAppUrl, isExternalLinkAllowed } from "./app-url.js";

const RENDERER = "/Applications/Nexus.app/Contents/Resources/app.asar/out/renderer";

describe("isAppUrl", () => {
  it("accepts the built renderer's files in production", () => {
    expect(isAppUrl(pathToFileURL(`${RENDERER}/main-window.html`).toString(), undefined, RENDERER)).toBe(true);
    expect(isAppUrl(`${pathToFileURL(`${RENDERER}/session-window.html`)}?sessionId=x`, undefined, RENDERER)).toBe(true);
  });

  it("rejects other local files, including ones that escape with ..", () => {
    expect(isAppUrl("file:///Users/me/Downloads/evil.html", undefined, RENDERER)).toBe(false);
    expect(isAppUrl(`file://${RENDERER}/../../evil.html`, undefined, RENDERER)).toBe(false);
    expect(isAppUrl(`file://${RENDERER}-other/x.html`, undefined, RENDERER)).toBe(false);
  });

  it("accepts only the dev server's origin in development", () => {
    const dev = "http://localhost:5173";
    expect(isAppUrl("http://localhost:5173/main-window.html", dev, RENDERER)).toBe(true);
    expect(isAppUrl("http://localhost:5174/main-window.html", dev, RENDERER)).toBe(false);
    expect(isAppUrl(pathToFileURL(`${RENDERER}/main-window.html`).toString(), dev, RENDERER)).toBe(false);
  });

  it("rejects remote pages and garbage", () => {
    expect(isAppUrl("https://example.com/", undefined, RENDERER)).toBe(false);
    expect(isAppUrl("not a url", undefined, RENDERER)).toBe(false);
  });
});

describe("isExternalLinkAllowed", () => {
  it("allows https and mailto only", () => {
    expect(isExternalLinkAllowed("https://github.com/")).toBe(true);
    expect(isExternalLinkAllowed("mailto:a@example.com")).toBe(true);
    for (const url of ["http://example.com", "file:///etc/passwd", "javascript:alert(1)", "smb://x", "nope"]) {
      expect(isExternalLinkAllowed(url)).toBe(false);
    }
  });
});
