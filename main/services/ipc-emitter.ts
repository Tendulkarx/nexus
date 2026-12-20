/**
 * Sends backend→renderer events. Renderer subscribes via
 * window.nexusAPI.ipc.on(channel, cb), which is backed by ipcRenderer.on — so
 * we deliver with webContents.send().
 *
 * emitToRenderer broadcasts to every window (transfer progress, session
 * status). High-volume streams that belong to one window (terminal output,
 * VNC frames) go through emitToOwner instead, so other windows — Settings
 * included — never receive or deserialise them.
 */
import { BrowserWindow, type WebContents } from "electron";
import { logger } from "../logger.js";

export function emitToRenderer(channel: string, payload: unknown): void {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (err) {
      logger.warn("ipc-emitter", `Failed to emit ${channel}`, err);
    }
  }
}

/** Sends to one window's renderer; a destroyed (closed, reloading) owner is skipped. Returns whether it was sent. */
export function emitToOwner(owner: WebContents, channel: string, payload: unknown): boolean {
  if (owner.isDestroyed()) return false;
  try {
    owner.send(channel, payload);
    return true;
  } catch (err) {
    logger.warn("ipc-emitter", `Failed to emit ${channel}`, err);
    return false;
  }
}
