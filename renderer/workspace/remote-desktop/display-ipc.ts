/**
 * Typed callers for the display channels added for the RDP toolbar and window
 * binding (display:setVisible / detach / sendCtrlAltDel / resolution). They live here
 * rather than in lib/ipc.ts only because that file is being changed in
 * parallel; fold them into `ipc.display` when convenient.
 */
import {
  IPC,
  type DisplayDesktopEvent,
  type DisplayDetachRequest,
  type DisplaySendCtrlAltDelRequest,
  type DisplaySetResolutionRequest,
  type DisplaySetVisibleRequest,
  type OkResult,
} from "@shared/ipc-contract";

function invoke<TResult>(channel: string, payload: unknown): Promise<TResult> {
  return window.nexusAPI.ipc.invoke<TResult>(channel, payload);
}

export const displayIpc = {
  setVisible: (req: DisplaySetVisibleRequest) => invoke<OkResult>(IPC.display.setVisible, req),
  detach: (req: DisplayDetachRequest) => invoke<OkResult>(IPC.display.detach, req),
  sendCtrlAltDel: (req: DisplaySendCtrlAltDelRequest) => invoke<OkResult>(IPC.display.sendCtrlAltDel, req),
  setResolution: (req: DisplaySetResolutionRequest) => invoke<OkResult>(IPC.display.setResolution, req),
  onDesktop: (handler: (event: DisplayDesktopEvent) => void) =>
    window.nexusAPI.ipc.on(IPC.display.desktop, (_event, payload) => handler(payload as DisplayDesktopEvent)),
};

/** Strips Electron's "Error invoking remote method 'x': Error: " prefix from a rejected invoke. */
export function ipcErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/, "");
}
