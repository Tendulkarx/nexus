/**
 * IPC handlers for interactive terminals — SSH shells and mosh sessions both
 * flow through here. open/resize/close are invoke calls; keystrokes arrive
 * fire-and-forget on terminal:input; output streams back via terminal:data
 * events to the window that opened the terminal, which acks what it has
 * parsed on terminal:ack (see TerminalService).
 */
import { ipcMain } from "electron";

import { asRecord, reqNumber, reqString } from "./validate.js";
import { terminalService } from "../services/terminal-service.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";

export function registerTerminalHandlers(): void {
  ipcMain.handle(IPC.terminal.open, async (event, payload: unknown) => {
    const obj = asRecord(payload, "terminal:open");
    const terminalId = await terminalService.open(
      reqString(obj, "sessionId", "terminal:open"),
      reqNumber(obj, "cols", "terminal:open"),
      reqNumber(obj, "rows", "terminal:open"),
      event.sender,
    );
    return { terminalId };
  });

  ipcMain.handle(IPC.terminal.resize, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "terminal:resize");
    terminalService.resize(
      reqString(obj, "terminalId", "terminal:resize"),
      reqNumber(obj, "cols", "terminal:resize"),
      reqNumber(obj, "rows", "terminal:resize"),
    );
    return { ok: true as const };
  });

  ipcMain.handle(IPC.terminal.close, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "terminal:close");
    terminalService.close(reqString(obj, "terminalId", "terminal:close"));
    return { ok: true as const };
  });

  // Fire-and-forget keystrokes from the renderer. `data` may be any string
  // (including control sequences), so it is validated as a plain string here.
  ipcMain.on(IPC.terminal.input, (_e, payload: unknown) => {
    try {
      const obj = asRecord(payload, "terminal:input");
      const data = obj.data;
      if (typeof data !== "string") return;
      terminalService.input(reqString(obj, "terminalId", "terminal:input"), data);
    } catch {
      // Ignore malformed input frames.
    }
  });

  // Flow control: how much output xterm has parsed since the last ack.
  ipcMain.on(IPC.terminal.ack, (_e, payload: unknown) => {
    try {
      const obj = asRecord(payload, "terminal:ack");
      const bytes = obj.bytes;
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return;
      terminalService.ack(reqString(obj, "terminalId", "terminal:ack"), bytes);
    } catch {
      // Ignore malformed ack frames.
    }
  });
}
