/**
 * IPC handlers for Remote Desktop (rdp) sessions. Unlike file-session
 * handlers, these never carry pixel data — display:connect/resize only tell
 * the main process where to position the native child view that the
 * `nexus-display-host` addon composites directly into a window (see
 * services/sessions/display-session.ts + services/native-display-host.ts).
 * Status changes (connecting/connected/error/closed) and trust prompts stream
 * back to the window that last called display:connect.
 */
import { BrowserWindow, ipcMain, type WebContents } from "electron";

import { asRecord, reqBool, reqNumber, reqString } from "./validate.js";
import { sessionManager } from "../services/session-manager.js";
import type { DisplaySession } from "../services/sessions/display-session.js";
import { logger } from "../logger.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { DisplayBounds } from "../../renderer/shared/ipc-contract.js";

function reqBounds(obj: Record<string, unknown>, context: string): DisplayBounds {
  const bounds = asRecord(obj.bounds, context);
  return {
    x: reqNumber(bounds, "x", context),
    y: reqNumber(bounds, "y", context),
    width: reqNumber(bounds, "width", context),
    height: reqNumber(bounds, "height", context),
  };
}

/**
 * One status/trust forwarding binding per session, replaced (never stacked)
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
  windowBindings.set(session, () => {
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

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error("display:connect: no owning window for this session");

    const session = sessionManager.getDisplay(sessionId);
    bindToWindow(sessionId, session, window);
    try {
      // Starts the connection, or moves a running one's view into this window.
      // Native failures arrive as an "error" status rather than a throw.
      session.connectNative(window, bounds);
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
    sessionManager.getDisplay(sessionId).resizeNative(bounds, senderWindow(event.sender));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.display.setVisible, (event, payload: unknown) => {
    const obj = asRecord(payload, "display:setVisible");
    const sessionId = reqString(obj, "sessionId", "display:setVisible");
    const visible = reqBool(obj, "visible", "display:setVisible");
    sessionManager.getDisplay(sessionId).setVisible(visible, senderWindow(event.sender));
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
    const trusted = reqBool(obj, "trusted", "display:trustDecision");
    await sessionManager.getDisplay(sessionId).resolveTrust(trusted);
    return { ok: true as const };
  });
}
