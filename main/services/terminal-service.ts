/**
 * Manages interactive shell channels — SSH shells (SshSession), mosh
 * sessions (MoshSession), local shells (LocalShellSession), telnet and serial
 * share this service, since all hand back the same TerminalChannel duck type
 * from their openShell() method (see sessions/terminal-channel.ts). Server
 * output is coalesced over a short interval before being emitted to the
 * renderer to avoid per-byte IPC.
 *
 * Output goes only to the window that opened the terminal (its WebContents is
 * recorded on terminal:open), and closing or reloading that window closes its
 * terminals. Raw chunks are decoded with a per-terminal StringDecoder so a
 * UTF-8 sequence split across two reads isn't turned into two U+FFFDs.
 *
 * Flow control (shared/flow-control.ts): every emitted chunk's length counts
 * as unacknowledged until the renderer's terminal:ack says xterm has parsed
 * it. Above TERMINAL_HIGH_WATERMARK the channel is paused — ssh2 channels,
 * node-pty (local shells and mosh), telnet sockets and serial ports all
 * implement pause()/resume() — so `cat hugefile` backs up into the server or
 * the pty instead of growing memory in both processes. It resumes below
 * TERMINAL_LOW_WATERMARK. A channel without pause() just keeps buffering.
 */
import { randomUUID } from "crypto";
import { StringDecoder } from "string_decoder";

import { logger } from "../logger.js";

import { emitToOwner, emitToRenderer } from "./ipc-emitter.js";
import { sessionManager } from "./session-manager.js";
import { OSC7_SHELL_INTEGRATION_SNIPPET, stripInjectedEcho } from "./shell-integration.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import { FlowController, TERMINAL_HIGH_WATERMARK, TERMINAL_LOW_WATERMARK } from "../../renderer/shared/flow-control.js";
import type { TerminalDataEvent, TerminalExitEvent } from "@shared/ipc-contract";
import type { WebContents } from "electron";
import type { TerminalChannel } from "./sessions/terminal-channel.js";

const FLUSH_INTERVAL_MS = 16;
/** Longest the first output waits for the shell hook's marker (a shell that can't run it never sends one). */
const HOOK_HOLD_MS = 3000;

interface Terminal {
  channel: TerminalChannel;
  /** The window that opened it; null only for callers outside IPC (falls back to broadcasting). */
  owner: WebContents | null;
  onOwnerGone: (() => void) | null;
  stdout: StringDecoder;
  stderr: StringDecoder;
  flow: FlowController;
  buffer: string[];
  flushTimer: NodeJS.Timeout | null;
  /** Output held back while the injected hook is echoed and run; null once released. */
  held: string | null;
  holdTimer: NodeJS.Timeout | null;
}

export class TerminalService {
  private terminals = new Map<string, Terminal>();

  async open(sessionId: string, cols: number, rows: number, owner: WebContents | null = null): Promise<string> {
    const session = sessionManager.getTerminal(sessionId);
    const channel = await session.openShell(cols, rows, owner);
    const terminalId = randomUUID();
    const term: Terminal = {
      channel,
      owner,
      onOwnerGone: null,
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
      flow: new FlowController(TERMINAL_HIGH_WATERMARK, TERMINAL_LOW_WATERMARK),
      buffer: [],
      flushTimer: null,
      held: null,
      holdTimer: null,
    };
    this.terminals.set(terminalId, term);

    const decode = (decoder: StringDecoder, data: Buffer | string) =>
      typeof data === "string" ? data : decoder.write(data);
    channel.on("data", (data: Buffer | string) => this.enqueue(terminalId, decode(term.stdout, data)));
    channel.stderr?.on("data", (data: Buffer | string) => this.enqueue(terminalId, decode(term.stderr, data)));

    channel.on("close", () => this.handleExit(terminalId, null));
    channel.on("exit", (code: number | null) => this.handleExit(terminalId, code));

    // The window going away (closed, reloaded) ends its shells; nobody is left to read or ack them.
    if (owner) {
      term.onOwnerGone = () => this.close(terminalId);
      owner.once("destroyed", term.onOwnerGone);
    }

    // Set up OSC 7 cwd reporting before any user onConnectCommand, so a `cd`
    // inside that command is picked up too — both run unconditionally, the
    // hook isn't an opt-in setting.
    if (session.injectShellIntegration !== false) {
      term.held = "";
      term.holdTimer = setTimeout(() => this.release(terminalId, term.held ?? ""), HOOK_HOLD_MS);
      channel.write(`${OSC7_SHELL_INTEGRATION_SNIPPET}\n`);
    }
    if (session.onConnectCommand) {
      this.writeCommandLines(channel, session.onConnectCommand);
    }

    logger.info("terminal", "Opened terminal", { terminalId, sessionId });
    return terminalId;
  }

  private writeCommandLines(channel: TerminalChannel, text: string): void {
    for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
      channel.write(`${line}\n`);
    }
  }

  private send(term: Terminal, channel: string, payload: unknown): void {
    if (term.owner) emitToOwner(term.owner, channel, payload);
    else emitToRenderer(channel, payload);
  }

  private enqueue(terminalId: string, chunk: string): void {
    if (!chunk) return;
    const term = this.terminals.get(terminalId);
    if (!term) return;
    if (term.held !== null) {
      term.held += chunk;
      const cleaned = stripInjectedEcho(term.held);
      if (cleaned !== null) this.release(terminalId, cleaned);
      return;
    }
    term.buffer.push(chunk);
    if (term.flushTimer) return;
    term.flushTimer = setTimeout(() => this.flush(terminalId), FLUSH_INTERVAL_MS);
  }

  private flush(terminalId: string): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    if (term.flushTimer) clearTimeout(term.flushTimer);
    term.flushTimer = null;
    if (term.buffer.length === 0) return;
    const chunk = term.buffer.join("");
    term.buffer = [];
    this.send(term, IPC.terminal.data, { terminalId, chunk } satisfies TerminalDataEvent);
    // Only count what can be acked: with no owner there's no single renderer to wait for.
    if (term.owner && term.flow.sent(chunk.length) === "pause") this.setPaused(term, true);
  }

  private setPaused(term: Terminal, paused: boolean): void {
    try {
      if (paused) term.channel.pause?.();
      else term.channel.resume?.();
    } catch (err) {
      logger.warn("terminal", paused ? "Couldn't pause channel" : "Couldn't resume channel", err);
    }
  }

  /** Ends the hold on a terminal's first output, sending `text` in its place. */
  private release(terminalId: string, text: string): void {
    const term = this.terminals.get(terminalId);
    if (!term || term.held === null) return;
    if (term.holdTimer) clearTimeout(term.holdTimer);
    term.held = null;
    term.holdTimer = null;
    if (text) this.enqueue(terminalId, text);
  }

  input(terminalId: string, data: string): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    term.channel.write(data);
  }

  /** The renderer finished parsing `chars` characters of this terminal's output. */
  ack(terminalId: string, chars: number): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    if (term.flow.acked(chars) === "resume") this.setPaused(term, false);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    term.channel.setWindow(rows, cols, 0, 0);
  }

  close(terminalId: string): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    // A paused channel may never deliver its close; let it drain.
    if (term.flow.isPaused) this.setPaused(term, false);
    try {
      term.channel.close();
    } catch {
      // Best-effort.
    }
  }

  private handleExit(terminalId: string, code: number | null): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    this.release(terminalId, term.held ?? "");
    const tail = term.stdout.end() + term.stderr.end();
    if (tail) this.enqueue(terminalId, tail);
    this.flush(terminalId);
    if (term.holdTimer) clearTimeout(term.holdTimer);
    if (term.owner && term.onOwnerGone && !term.owner.isDestroyed()) {
      term.owner.removeListener("destroyed", term.onOwnerGone);
    }
    this.terminals.delete(terminalId);
    this.send(term, IPC.terminal.exit, { terminalId, code } satisfies TerminalExitEvent);
    logger.info("terminal", "Terminal exited", { terminalId, code });
  }

  closeAll(): void {
    for (const [id, term] of this.terminals) {
      if (term.flushTimer) clearTimeout(term.flushTimer);
      if (term.holdTimer) clearTimeout(term.holdTimer);
      try {
        term.channel.close();
      } catch {
        // Best-effort.
      }
      this.terminals.delete(id);
    }
  }
}

export const terminalService = new TerminalService();
