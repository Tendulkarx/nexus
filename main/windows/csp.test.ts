import { createHash } from "crypto";

import { describe, it, expect } from "vitest";

import { contentSecurityPolicy, injectContentSecurityPolicy, inlineScripts } from "./csp.js";

const THEME = `\n      if (window.matchMedia("(prefers-color-scheme: dark)").matches) {}\n    `;
const HTML = `<!doctype html><html><head><meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'" />
<script>${THEME}</script>
<script type="module" crossorigin src="./assets/main.js"></script>
</head><body></body></html>`;

function directive(csp: string, name: string): string {
  return csp.split("; ").find((d) => d.startsWith(`${name} `)) ?? "";
}

describe("inlineScripts", () => {
  it("returns only inline script bodies", () => {
    expect(inlineScripts(HTML)).toEqual([THEME]);
  });
});

describe("contentSecurityPolicy", () => {
  it("production: no unsafe-inline scripts or remote connections, inline scripts allowed by hash", () => {
    const csp = contentSecurityPolicy("production", HTML);
    const hash = createHash("sha256").update(THEME).digest("base64");
    expect(directive(csp, "script-src")).toBe(`script-src 'self' 'sha256-${hash}'`);
    expect(directive(csp, "connect-src")).toBe("connect-src 'self'");
    expect(directive(csp, "img-src")).toBe("img-src 'self' data: blob:");
    expect(csp).not.toMatch(/https:|file:|localhost/);
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
  });

  it("development: allows Vite's dev server, HMR socket and inline preamble", () => {
    const csp = contentSecurityPolicy("development", HTML);
    expect(directive(csp, "script-src")).toContain("'unsafe-inline'");
    expect(directive(csp, "connect-src")).toContain("ws://localhost:*");
  });
});

describe("injectContentSecurityPolicy", () => {
  it("replaces an existing CSP meta and places the new one after <meta charset>", () => {
    const out = injectContentSecurityPolicy(HTML, "production");
    expect(out.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(out.indexOf("Content-Security-Policy")).toBeGreaterThan(out.indexOf("charset"));
    expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.indexOf("<script"));
    expect(out).not.toContain("script-src 'unsafe-inline'");
  });
});
