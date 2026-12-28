/**
 * IPC handlers for Remote Desktop (rdp) sessions. Unlike file-session
 * handlers, these never carry pixel data — display:connect/resize only tell
 * the main process where to position the native child view that the
 * `nexus-display-host` addon composites directly into a window (see
 * services/sessions/display-session.ts + services/native-display-host.ts).
 * Status changes (connecting/connected/error/closed) and trust prompts stream
 * back to the window that last called display:connect.
 */
import { BrowserWindow, ipcMain, screen, type WebContents } from "electron";

import { asRecord, optString, reqBool, reqNumber, reqString } from "./validate.js";
import { sessionManager } from "../services/session-manager.js";
import type { DisplayPlacement, DisplaySession } from "../services/sessions/display-session.js";
import { logger } from "../logger.js";

import { isDisplayResolution, type DisplayResolution } from "../../renderer/shared/display-resolution.js";
import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { DisplayBounds } from "../../renderer/shared/ipc-contract.js";

function reqBounds(obj: Record<string, unknown>, context: string): DisplayBounds {
  const raw = asRecord(obj.bounds, context);
  const bounds = {
    x: reqNumber(raw, "x", context),
    y: reqNumber(raw, "y", context),
    width: reqNumber(raw, "width", context),
    height: reqNumber(raw, "height", context),
  };
  if (!Object.values(bounds).every(Number.isFinite)) throw new Error(`${context}: bounds must be finite`);
  return bounds;
}

/** An unknown resolution is an error, never quietly replaced by another. */
function reqResolution(value: string, context: string): DisplayResolution {
  if (!isDisplayResolution(value)) throw new Error(`${context}: unsupported resolution "${value.slice(0, 40)}"`);
  return value;
}

function placementIn(window: BrowserWindow | undefined, bounds: DisplayBounds): DisplayPlacement {
  const scaleFactor = window ? screen.getDisplayMatching(window.getBounds()).scaleFactor : 1;
  return { bounds, scaleFactor };
}

/**
 * One status/trust/desktop forwarding binding per session, replaced (never stacked)
 * on each display:connect so events go only to the window that holds the
 * view. Weak so a closed session's binding goes away with it.
 */
const windowBindings = new WeakMap<DisplaySession, () => void>();

function bindToWindow(sessionId: string, session: DisplaySession, window: BrowserWindow): void {
  windowBindings.get(session)?.();
  const offStatus = session.onStatus((state, message) => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC.display.status, { sessionId, state, message });
  });
  // See display:trustDecision below for the reply path.
  const offTrust = session.onTrustPrompt((event) => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC.display.trustPrompt, { sessionId, ...event });
  });
  const offDesktop = session.onDesktop((state) => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC.display.desktop, { sessionId, ...state });
  });
  windowBindings.set(session, () => {
    offDesktop();
    offStatus();
    offTrust();
  });
}

function senderWindow(sender: WebContents): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(sender) ?? undefined;
}

export function registerDisplayHandlers(): void {
  ipcMain.handle(IPC.display.connect, (event, payload: unknown) => {
    const obj = asRecord(payload, "display:connect");
    const sessionId = reqString(obj, "sessionId", "display:connect");
    const bounds = reqBounds(obj, "display:connect");
    const wanted = optString(obj, "resolution");
    const resolution = wanted === undefined ? undefined : reqResolution(wanted, "display:connect");
    const restart = obj.restart === true;

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error("display:connect: no owning window for this session");

    const session = sessionManager.getDisplay(sessionId);
    bindToWindow(sessionId, session, window);
    try {
      // Starts the connection, or moves a running one's view into this window.
      // Native failures arrive as an "error" status rather than a throw.
      session.connectNative(window, placementIn(window, bounds), { resolution, restart });
    } catch (err) {
      logger.error("display-handler", "display:connect failed", { sessionId, err });
      throw err;
    }
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.resize, (event, payload: unknown) => {
    const obj = asRecord(payload, "display:resize");
    const sessionId = reqString(obj, "sessionId", "display:resize");
    const bounds = reqBounds(obj, "display:resize");
    const window = senderWindow(event.sender);
    sessionManager.getDisplay(sessionId).resizeNative(placementIn(window, bounds), window);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.setResolution, (_e, payload: unknown) => {
    const obj = asRecord(payload, "display:setResolution");
    const sessionId = reqString(obj, "sessionId", "display:setResolution");
    const resolution = reqResolution(reqString(obj, "resolution", "display:setResolution"), "display:setResolution");
    sessionManager.getDisplay(sessionId).setResolution(resolution);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.setVisible, (event, payload: unknown) => {
    const obj = asRecord(payload, "display:setVisible");
    const sessionId = reqString(obj, "sessionId", "display:setVisible");
    const visible = reqBool(obj, "visible", "display:setVisible");
    sessionManager.getDisplay(sessionId).setVisible(visible, senderWindow(event.sender), obj.focus === true);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.detach, (event, payload: unknown) => {
    const obj = asRecord(payload, "display:detach");
    const sessionId = reqString(obj, "sessionId", "display:detach");
    sessionManager.getDisplay(sessionId).detachNative(senderWindow(event.sender));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.sendCtrlAltDel, (_e, payload: unknown) => {
    const obj = asRecord(payload, "display:sendCtrlAltDel");
    const sessionId = reqString(obj, "sessionId", "display:sendCtrlAltDel");
    sessionManager.getDisplay(sessionId).sendCtrlAltDel();
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.disconnect, (_e, payload: unknown) => {
    const obj = asRecord(payload, "display:disconnect");
    const sessionId = reqString(obj, "sessionId", "display:disconnect");
    // Ends the RDP connection but keeps the session, so the pane can reconnect.
    sessionManager.getDisplay(sessionId).stopNative();
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.trustDecision, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "display:trustDecision");
    const sessionId = reqString(obj, "sessionId", "display:trustDecision");
    const promptId = reqString(obj, "promptId", "display:trustDecision");
    const trusted = reqBool(obj, "trusted", "display:trustDecision");
    await sessionManager.getDisplay(sessionId).resolveTrust(promptId, trusted);
    return { ok: true as const };
  });
}
