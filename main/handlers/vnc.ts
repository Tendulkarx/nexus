/**
 * IPC for VNC viewers: noVNC in the renderer talks to the server through
 * these channels (see services/vnc-bridge.ts).
 */
import { ipcMain } from "electron";

import { asRecord, reqString } from "./validate.js";
import { sessionManager } from "../services/session-manager.js";
import { sessionOwnership } from "../services/session-ownership.js";
import { vncBridge } from "../services/vnc-bridge.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { VncCredentials, VncOpenResult } from "@shared/ipc-contract";

export function registerVncHandlers(): void {
  ipcMain.handle(IPC.vnc.open, async (event, payload: unknown): Promise<VncOpenResult> => {
    const sessionId = reqString(asRecord(payload, "vnc:open"), "sessionId", "vnc:open");
    return { channelId: await vncBridge.open(sessionId, event.sender) };
  });

  ipcMain.on(IPC.vnc.send, (_event, payload: unknown) => {
    const obj = asRecord(payload, "vnc:send");
    if (obj.data instanceof Uint8Array) vncBridge.send(reqString(obj, "channelId", "vnc:send"), obj.data);
  });

  // Backpressure: bytes noVNC has consumed (see vnc-bridge.ts).
  ipcMain.on(IPC.vnc.ack, (_event, payload: unknown) => {
    try {
      const obj = asRecord(payload, "vnc:ack");
      const bytes = obj.bytes;
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return;
      vncBridge.ack(reqString(obj, "channelId", "vnc:ack"), bytes);
    } catch {
      // Ignore malformed ack frames.
    }
  });

  ipcMain.handle(IPC.vnc.close, async (_e, payload: unknown) => {
    vncBridge.close(reqString(asRecord(payload, "vnc:close"), "channelId", "vnc:close"));
    return { ok: true as const };
  });

  // The one channel that hands a saved password to a renderer, so only the
  // window(s) showing that session get it — not any window that knows a sessionId.
  ipcMain.handle(IPC.vnc.credentials, async (event, payload: unknown): Promise<VncCredentials> => {
    const sessionId = reqString(asRecord(payload, "vnc:credentials"), "sessionId", "vnc:credentials");
    const session = sessionManager.getVnc(sessionId);
    if (!sessionOwnership.isOwnedBy(sessionId, event.sender.id)) {
      throw new Error("vnc:credentials: this window doesn't own that session");
    }
    return session.credentials();
  });
}
