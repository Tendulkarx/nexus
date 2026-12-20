/**
 * Thin, lazily-loaded wrapper around the `native/nexus-display-host` addon —
 * a Node-API (node-addon-api) module written in Objective-C++ that embeds a
 * native NSView (driving a live RDP session) as a child view directly
 * inside a BrowserWindow, composited by macOS itself rather than drawn via a
 * web canvas. See native/nexus-display-host/README.md for the build steps
 * (requires Xcode Command Line Tools; `npm run build:native` vendors a
 * from-source FreeRDP build automatically) — this repo ships the addon's
 * *source*, not a prebuilt binary, so `npm run build:native` must be run
 * locally before any of this actually works.
 *
 * Loading is lazy and wrapped so the rest of the app (file sessions, the
 * terminal, transfers — everything that isn't rdp) works completely
 * normally even when the native addon hasn't been built yet. Only connecting
 * to an rdp profile touches this module, and a load failure becomes a
 * plain-words message for the Remote Desktop pane (see addonLoadMessage).
 *
 * Every native call returns immediately: the addon never waits for its RDP
 * worker thread (see rdp_backend.h for the threading model).
 */
import { createRequire } from "module";
import * as path from "path";
import { fileURLToPath } from "url";

import { app } from "electron";

import { logger } from "../logger.js";

import type { DisplayBounds, DisplaySessionState, Protocol } from "@shared/ipc-contract";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export interface NativeDisplayConnectOptions {
  sessionId: string;
  protocol: Extract<Protocol, "rdp">;
  host: string;
  port: number;
  username: string;
  secret: string | null;
  /** Native window handle buffer from BrowserWindow.getNativeWindowHandle(). */
  nativeWindowHandle: Buffer;
  bounds: DisplayBounds;
  onStatus: (state: DisplaySessionState, message?: string) => void;
  /**
   * Called when the RDP backend needs a trust decision for the server's TLS
   * certificate (first connection, or a changed fingerprint) — see
   * rdp_backend.mm's NexusVerifyCertificateEx. The native connect handshake
   * blocks on its own background thread until resolveCertificateTrust() is
   * called for this sessionId (or the session is destroyed).
   */
  onCertificateVerify: (fingerprint: string) => void;
}

interface NativeAddon {
  /** Returns false if the native side refused to start (it has already reported why through onStatus). */
  createSession(options: {
    sessionId: string;
    protocol: string;
    host: string;
    port: number;
    username: string;
    secret: string | null;
    nativeWindowHandle: Buffer;
    bounds: DisplayBounds;
    onStatus: (state: string, message?: string) => void;
    onCertificateVerify: (fingerprint: string) => void;
  }): boolean;
  /** Moves the live view into another window's content view; false if the session has no view. */
  attachSession(sessionId: string, nativeWindowHandle: Buffer, bounds: DisplayBounds): boolean;
  /** Removes the view from its window, keeping the connection. */
  detachSession(sessionId: string): void;
  resizeSession(sessionId: string, bounds: DisplayBounds): void;
  setSessionVisible(sessionId: string, visible: boolean): void;
  sendCtrlAltDel(sessionId: string): void;
  destroySession(sessionId: string): void;
  resolveCertificateTrust(sessionId: string, trusted: boolean): void;
}

let addon: NativeAddon | null = null;
let loadError: Error | null = null;

function resolveAddonPath(): string {
  // Packaged builds unpack native addons out of the asar archive (see the
  // `asarUnpack` entry this feature adds to package.json's "build" config);
  // dev builds load straight from the repo's native/ directory.
  return app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "native", "nexus-display-host", "build", "Release", "nexus_display_host.node")
    : path.join(__dirname, "..", "..", "native", "nexus-display-host", "build", "Release", "nexus_display_host.node");
}

/** What the Remote Desktop pane shows when the addon can't be loaded. */
export function addonLoadMessage(platform: NodeJS.Platform, packaged: boolean): string {
  if (platform !== "darwin") return "Remote Desktop is only available on macOS.";
  if (packaged) {
    return "Remote Desktop isn't available: Nexus couldn't load its Remote Desktop component. Reinstalling Nexus may fix this.";
  }
  return "Remote Desktop isn't available because its native component hasn't been built. Run `npm run build:native`, then restart Nexus.";
}

function loadAddon(): NativeAddon {
  if (addon) return addon;
  if (loadError) throw loadError;
  try {
    addon = require(resolveAddonPath()) as NativeAddon;
    return addon;
  } catch (err) {
    logger.warn("native-display-host", "Couldn't load the native Remote Desktop addon", {
      path: resolveAddonPath(),
      error: err instanceof Error ? err.message : String(err),
    });
    loadError = new Error(addonLoadMessage(process.platform, app.isPackaged));
    throw loadError;
  }
}

/** Runs a call against the loaded addon; a no-op if it never loaded (then nothing native exists to act on). */
function withAddon<T>(fallback: T, call: (native: NativeAddon) => T): T {
  if (!addon) return fallback;
  try {
    return call(addon);
  } catch (err) {
    logger.warn("native-display-host", "Native display call failed", { err });
    return fallback;
  }
}

export const nativeDisplayHost = {
  /** Throws (with a user-readable message) if the addon can't be loaded; returns false if the native side refused to start. */
  connect(options: NativeDisplayConnectOptions): boolean {
    const native = loadAddon();
    return native.createSession({
      sessionId: options.sessionId,
      protocol: options.protocol,
      host: options.host,
      port: options.port,
      username: options.username,
      secret: options.secret,
      nativeWindowHandle: options.nativeWindowHandle,
      bounds: options.bounds,
      onStatus: (state, message) => options.onStatus(state as DisplaySessionState, message),
      onCertificateVerify: options.onCertificateVerify,
    });
  },

  attach(sessionId: string, nativeWindowHandle: Buffer, bounds: DisplayBounds): boolean {
    return withAddon(false, (native) => native.attachSession(sessionId, nativeWindowHandle, bounds));
  },

  detach(sessionId: string): void {
    withAddon(undefined, (native) => native.detachSession(sessionId));
  },

  resize(sessionId: string, bounds: DisplayBounds): void {
    withAddon(undefined, (native) => native.resizeSession(sessionId, bounds));
  },

  setVisible(sessionId: string, visible: boolean): void {
    withAddon(undefined, (native) => native.setSessionVisible(sessionId, visible));
  },

  sendCtrlAltDel(sessionId: string): void {
    withAddon(undefined, (native) => native.sendCtrlAltDel(sessionId));
  },

  /** Answers a pending onCertificateVerify prompt, waking the backend thread blocked inside the native connect handshake. */
  resolveCertificateTrust(sessionId: string, trusted: boolean): void {
    withAddon(undefined, (native) => native.resolveCertificateTrust(sessionId, trusted));
  },

  /** Stops the RDP connection (without waiting for it) and removes the view. */
  destroy(sessionId: string): void {
    withAddon(undefined, (native) => native.destroySession(sessionId));
  },

  get isAvailable(): boolean {
    try {
      loadAddon();
      return true;
    } catch {
      return false;
    }
  },
};
