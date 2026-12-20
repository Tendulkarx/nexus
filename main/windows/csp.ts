/**
 * The renderer windows' Content-Security-Policy, injected into each HTML page
 * at build time by the plugin in electron.vite.config.ts (so the three pages
 * can't drift apart). Pure, so it's tested without Vite.
 *
 * Production is strict: scripts only from the app itself plus the exact
 * inline scripts the page ships (allowed by hash — today, the dark-mode
 * snippet that must run before first paint), no network access from the
 * page (AI calls, SSH, VNC bytes etc. all go through main over IPC).
 * Development additionally allows Vite's dev server, HMR websocket and
 * react-refresh's inline preamble.
 */
import { createHash } from "crypto";

/** Inline <script> bodies (no src attribute) in `html`. */
export function inlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    if (m[2].length > 0) scripts.push(m[2]);
  }
  return scripts;
}

function sha256Source(script: string): string {
  return `'sha256-${createHash("sha256").update(script, "utf8").digest("base64")}'`;
}

const DEV_HOSTS = "http://localhost:* http://127.0.0.1:*";
const DEV_SOCKETS = "ws://localhost:* ws://127.0.0.1:*";

export function contentSecurityPolicy(mode: "development" | "production", html: string): string {
  const dev = mode === "development";
  const scriptSrc = dev
    ? `'self' 'unsafe-inline' ${DEV_HOSTS}`
    : ["'self'", ...inlineScripts(html).map(sha256Source)].join(" ");
  const directives: [string, string][] = [
    ["default-src", "'self'"],
    ["base-uri", "'none'"],
    ["object-src", "'none'"],
    ["form-action", "'none'"],
    ["script-src", scriptSrc],
    // Radix and xterm set inline styles; Tailwind's output is a file.
    ["style-src", dev ? `'self' 'unsafe-inline' ${DEV_HOSTS}` : "'self' 'unsafe-inline'"],
    ["img-src", dev ? `'self' data: blob: ${DEV_HOSTS}` : "'self' data: blob:"],
    ["font-src", dev ? `'self' data: ${DEV_HOSTS}` : "'self' data:"],
    ["connect-src", dev ? `'self' ${DEV_HOSTS} ${DEV_SOCKETS}` : "'self'"],
    ["media-src", "'self' data: blob:"],
    ["worker-src", "'self' blob:"],
    ["frame-src", "'none'"],
  ];
  return directives.map(([name, value]) => `${name} ${value}`).join("; ");
}

/** Puts the CSP <meta> right after <meta charset> (before any script), replacing one already there. */
export function injectContentSecurityPolicy(html: string, mode: "development" | "production"): string {
  const withoutExisting = html.replace(/\s*<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, "");
  const meta = `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(mode, withoutExisting)}" />`;
  const charset = /<meta\s+charset=[^>]*>/i.exec(withoutExisting);
  if (charset) {
    const at = charset.index + charset[0].length;
    return `${withoutExisting.slice(0, at)}\n    ${meta}${withoutExisting.slice(at)}`;
  }
  return withoutExisting.replace(/<head>/i, `<head>\n    ${meta}`);
}
