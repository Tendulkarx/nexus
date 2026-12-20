/**
 * terminal:data and terminal:exit for every pane in this window arrive on one
 * listener each and are routed by terminalId (see lib/keyed-dispatch.ts), so
 * a chunk reaches only its own pane instead of every pane filtering it.
 */
import { ipc } from "@renderer/lib/ipc";
import { createKeyedDispatcher } from "@renderer/lib/keyed-dispatch";
import type { TerminalDataEvent, TerminalExitEvent } from "@shared/ipc-contract";

const dataEvents = createKeyedDispatcher<TerminalDataEvent>(
  (l) => ipc.terminal.onData(l),
  (e) => e.terminalId,
);
const exitEvents = createKeyedDispatcher<TerminalExitEvent>(
  (l) => ipc.terminal.onExit(l),
  (e) => e.terminalId,
);

export function onTerminalData(terminalId: string, handler: (chunk: string) => void): () => void {
  return dataEvents.register(terminalId, (e) => handler(e.chunk));
}

export function onTerminalExit(terminalId: string, handler: (code: number | null) => void): () => void {
  return exitEvents.register(terminalId, (e) => handler(e.code));
}
