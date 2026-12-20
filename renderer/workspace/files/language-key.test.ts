import { describe, it, expect } from "vitest";

import { languageKey } from "./language-key.js";

describe("languageKey", () => {
  it("picks a language from the file name", () => {
    expect(languageKey("Dockerfile")).toBe("dockerfile");
    expect(languageKey("dockerfile.prod")).toBe("dockerfile");
    expect(languageKey("nginx.conf")).toBe("nginx");
    expect(languageKey("app.conf")).toBe("properties");
    expect(languageKey("deploy.SH")).toBe("shell");
    expect(languageKey("App.tsx")).toBe("tsx");
    expect(languageKey("index.mjs")).toBe("javascript");
    expect(languageKey("Info.plist")).toBe("xml");
    expect(languageKey("config.yml")).toBe("yaml");
  });

  it("falls back to plain text", () => {
    expect(languageKey("README")).toBeNull();
    expect(languageKey("archive.tar.gz")).toBeNull();
  });
});
