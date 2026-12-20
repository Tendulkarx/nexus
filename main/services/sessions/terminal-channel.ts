import type { PromptTarget } from "../auth-prompts.js";

/**
 * The narrow shell-channel interface TerminalService needs — satisfied
 * structurally by both ssh2's ClientChannel (SshSession.openShell) and
 * MoshSession's wrapper around a locally-spawned mosh-client process.
 */
export interface TerminalChannel {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  write(data: string): unknown;
  setWindow(rows: number, cols: number, height: number, width: number): unknown;
  close(): unknown;
  /**
   * Flow control: stop emitting "data" until resume(), letting the source back
   * up (ssh2's channel window, the pty, the socket). ssh2's ClientChannel has
   * both as a stream; PtyChannel, TelnetChannel and SerialChannel implement
   * them. Optional: TerminalService only buffers for a channel without them.
   */
  pause?(): unknown;
  resume?(): unknown;
}

/** Anything TerminalService can open a shell channel against — SshSession, MoshSession or LocalShellSession. */
export interface TerminalCapableSession {
  /** `opener` is the window opening the terminal (mosh asks it for sign-in details); others ignore it. */
  openShell(cols: number, rows: number, opener?: PromptTarget | null): Promise<TerminalChannel>;
  /** Command(s) to auto-type into each new shell opened on this session, one per line. */
  onConnectCommand: string | null;
  /** false skips typing the OSC 7 cwd hook into new shells; omitted means true. */
  injectShellIntegration?: boolean;
}
