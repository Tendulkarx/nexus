/**
 * Owns all live connections keyed by sessionId. Resolves credentials at connect
 * time (decrypting stored secrets or accepting an ad-hoc one) and tears sessions
 * down on disconnect / app quit.
 */
import { randomUUID } from "crypto";

import { logger } from "../logger.js";

import { activityLog } from "./activity-log.js";
import { emitToRenderer } from "./ipc-emitter.js";
import { connectionStore } from "./connection-store.js";
import { credentialVault } from "./credential-vault.js";
import { notify } from "./notification-service.js";
import { BaseSession } from "./sessions/base-session.js";
import { DisplaySession } from "./sessions/display-session.js";
import { FtpSession } from "./sessions/ftp-session.js";
import { LocalShellSession } from "./sessions/local-shell-session.js";
import { MoshSession } from "./sessions/mosh-session.js";
import { SerialSession } from "./sessions/serial-session.js";
import { NO_SIGN_IN_FACTORY, type SignInFactory } from "./sessions/ssh-auth.js";
import { SshSession } from "./sessions/ssh-session.js";
import { TelnetSession } from "./sessions/telnet-session.js";
import { VncSession } from "./sessions/vnc-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  ConnectionProfile,
  SessionConnectRequest,
  SessionDisconnectedEvent,
  SessionInfo,
} from "@shared/ipc-contract";
import type { PromptTarget } from "./auth-prompts.js";
import type { TerminalCapableSession } from "./sessions/terminal-channel.js";

/** Anything SessionManager can track: a filesystem session (BaseSession), a display session, a mosh session or a local shell. All expose `info` + `close()`. */
type ManagedSession =
  | BaseSession
  | DisplaySession
  | VncSession
  | MoshSession
  | LocalShellSession
  | TelnetSession
  | SerialSession;

const NO_FILESYSTEM_LABEL: Record<string, string> = {
  display: "Remote Desktop",
  mosh: "Mosh",
  local: "local shell",
  telnet: "Telnet",
  serial: "serial",
};

/** Who to ask when signing in needs the user (MFA codes, a password that isn't saved). */
export interface ConnectContext {
  /** The window that started the connect. */
  owner: PromptTarget | null;
  signInFor: SignInFactory;
}

const NO_CONTEXT: ConnectContext = { owner: null, signInFor: NO_SIGN_IN_FACTORY };

/** Per-session cleanup run before a session closes (port forwards, edit watchers, window ownership). */
export type TeardownHook = (sessionId: string) => Promise<void> | void;

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  private teardownHooks: TeardownHook[] = [];

  /**
   * Registers cleanup that must run whenever a session ends — explicit
   * disconnect, a dropped connection, or its last window going away. Hooks
   * run before session.close(), since some (remote port forwards) still need
   * the connection.
   */
  addTeardownHook(hook: TeardownHook): () => void {
    this.teardownHooks.push(hook);
    return () => {
      this.teardownHooks = this.teardownHooks.filter((h) => h !== hook);
    };
  }

  private async runTeardown(sessionId: string): Promise<void> {
    for (const hook of this.teardownHooks) {
      try {
        await hook(sessionId);
      } catch (err) {
        logger.warn("session-manager", "Session teardown step failed", err);
      }
    }
  }

  async connect(request: SessionConnectRequest, context: ConnectContext = NO_CONTEXT): Promise<SessionInfo> {
    const { profile, secret, jumpSecret } = await this.resolveProfile(request);
    const sessionId = randomUUID();

    // Real switch (not the old two-way ftp/ftps-else-ssh branch) so every
    // protocol is routed explicitly — previously anything that wasn't
    // ftp/ftps silently fell through to SshSession, which would have quietly
    // mishandled rdp instead of erroring.
    let session: ManagedSession;
    switch (profile.protocol) {
      case "ftp":
      case "ftps":
        session = await FtpSession.connect(sessionId, profile, secret);
        break;
      case "sftp":
      case "ssh":
        session = await SshSession.connect(sessionId, profile, secret, jumpSecret, context.signInFor(context.owner));
        break;
      case "rdp":
        // Unlike file sessions, this doesn't open a real connection yet — the
        // native view/session only starts once the renderer's Remote Desktop
        // tab is mounted and reports its bounds via display:connect.
        session = new DisplaySession(sessionId, profile, secret);
        break;
      case "vnc":
        // Like rdp, nothing connects until the renderer's VNC pane opens a channel (vnc:open).
        session = new VncSession(sessionId, profile, secret, jumpSecret, context.signInFor);
        break;
      case "mosh":
        // Like DisplaySession, this only checks that mosh-client is
        // installed locally — the actual SSH-bootstrap-then-mosh-client dance
        // happens lazily per terminal tab, see MoshSession.openShell().
        session = await MoshSession.connect(sessionId, profile, secret, jumpSecret, context.signInFor, context.owner);
        break;
      case "telnet":
        session = await TelnetSession.connect(sessionId, profile, secret);
        break;
      case "serial":
        session = await SerialSession.connect(sessionId, profile);
        break;
      default: {
        // Profiles are validated at the IPC boundary, but a stored or synced
        // profile from a newer version could still carry a protocol this build
        // doesn't know.
        const unknown: never = profile.protocol;
        throw new Error(`Unsupported protocol: ${String(unknown)}`);
      }
    }

    this.sessions.set(sessionId, session);
    logger.info("session-manager", "Connected", {
      sessionId,
      protocol: profile.protocol,
      host: profile.host,
    });
    // Only a saved profile (not an ad-hoc quick-connect) has a lastConnectedAt to record.
    if (request.profileId) {
      connectionStore
        .recordConnected(request.profileId)
        .catch((err) => logger.warn("session-manager", "Failed to record lastConnectedAt", err));
    }
    activityLog
      .record("connect", `Connected to ${profile.name} (${profile.host})`)
      .catch((err) => logger.warn("session-manager", "Failed to record activity log entry", err));

    // Only SshSession currently detects the underlying connection dying on
    // its own (ssh2's Client is a real EventEmitter for this) — FtpSession
    // and DisplaySession don't expose an equivalent signal yet.
    if (session instanceof SshSession) {
      session.onUnexpectedClose((reason) => {
        void this.handleUnexpectedDisconnect(sessionId, session.info, reason);
      });
    }

    return session.info;
  }

  /** Opens a shell on this Mac. No profile or credentials; each call is a separate session (its own tab). */
  openLocal(): SessionInfo {
    const sessionId = randomUUID();
    const session = new LocalShellSession(sessionId);
    this.sessions.set(sessionId, session);
    logger.info("session-manager", "Opened local shell session", { sessionId });
    return session.info;
  }

  /** Called when a session's underlying connection drops on its own (network loss, server restart, etc.) rather than via disconnect(). */
  private async handleUnexpectedDisconnect(sessionId: string, info: SessionInfo, reason: string): Promise<void> {
    // Already torn down by an explicit disconnect() that raced this — nothing to do.
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    logger.warn("session-manager", "Session disconnected unexpectedly", { sessionId, reason });
    emitToRenderer(IPC.session.disconnected, { sessionId, reason } satisfies SessionDisconnectedEvent);
    // The connection is gone, but its forwards' listeners, edit watchers and
    // the session's own resources (jump host, SFTP client) aren't.
    await this.runTeardown(sessionId);
    await session.close().catch((err) => logger.warn("session-manager", "Error closing dropped session", err));
    await activityLog
      .record("disconnect", `${info.name} (${info.host}) disconnected unexpectedly`, reason)
      .catch((err) => logger.warn("session-manager", "Failed to record activity log entry", err));
    void notify("Session disconnected", `${info.name} (${info.host}) disconnected unexpectedly`);
  }

  private async resolveProfile(
    request: SessionConnectRequest,
  ): Promise<{ profile: ConnectionProfile; secret: string | null; jumpSecret: string | null }> {
    if (request.profileId) {
      const stored = await connectionStore.getRaw(request.profileId);
      if (!stored) throw new Error(`Connection profile not found: ${request.profileId}`);
      // A freshly-typed password (request.secret) overrides any stored one.
      const secret = request.secret ?? (stored.secret ? await credentialVault.decrypt(stored.secret) : null);
      const jumpSecret = stored.jumpHost?.secret ? await credentialVault.decrypt(stored.jumpHost.secret) : null;
      return { profile: stored, secret, jumpSecret };
    }

    if (request.inlineProfile) {
      const input = request.inlineProfile;
      const profile: ConnectionProfile = {
        id: randomUUID(),
        name: input.name || `${input.username}@${input.host}`,
        protocol: input.protocol,
        host: input.host,
        port: input.port,
        username: input.username,
        authType: input.authType,
        privateKeyPath: input.privateKeyPath ?? null,
        folderId: null,
        tags: [],
        defaultRemotePath: input.defaultRemotePath ?? null,
        color: input.color ?? null,
        secret: null,
        agentForward: input.agentForward ?? false,
        x11Forward: input.x11Forward ?? false,
        onConnectCommand: input.onConnectCommand ?? null,
        jumpHost: input.jumpHost
          ? {
              host: input.jumpHost.host,
              port: input.jumpHost.port,
              username: input.jumpHost.username,
              authType: input.jumpHost.authType,
              privateKeyPath: input.jumpHost.privateKeyPath ?? null,
              secret: null,
            }
          : null,
      };
      return {
        profile,
        secret: input.secret ?? request.secret ?? null,
        jumpSecret: input.jumpHost?.secret ?? null,
      };
    }

    throw new Error("session:connect requires either profileId or inlineProfile");
  }

  /** Returns the session as a filesystem session (SFTP/SSH/FTP/FTPS), or throws for a display (rdp) or terminal-only (mosh, local) session. */
  get(sessionId: string): BaseSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`No active session: ${sessionId}`);
    if (!(session instanceof BaseSession)) {
      const kindLabel =
        session.info.kind === "display" ? NO_FILESYSTEM_LABEL.display : NO_FILESYSTEM_LABEL[session.info.protocol];
      throw new Error(`This connection is a ${kindLabel} session and has no filesystem`);
    }
    return session;
  }

  /** Returns the session as an SSH session (exec/forward-capable), or throws otherwise — used by remote:search and port forwards, which mosh can't support. */
  getSsh(sessionId: string): SshSession {
    const session = this.get(sessionId);
    if (!(session instanceof SshSession)) {
      throw new Error("This connection does not support an interactive terminal");
    }
    return session;
  }

  /** Returns the session as anything that can host an interactive terminal (SSH, Mosh, Telnet, serial or a local shell), or throws otherwise. */
  getTerminal(sessionId: string): TerminalCapableSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`No active session: ${sessionId}`);
    if (
      session instanceof SshSession ||
      session instanceof MoshSession ||
      session instanceof LocalShellSession ||
      session instanceof TelnetSession ||
      session instanceof SerialSession
    ) {
      return session;
    }
    throw new Error("This connection does not support an interactive terminal");
  }

  /** Returns the session as a VNC session, or throws otherwise. */
  getVnc(sessionId: string): VncSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`No active session: ${sessionId}`);
    if (!(session instanceof VncSession)) throw new Error("This connection is not a VNC session");
    return session;
  }

  /** Returns the session as a display (rdp) session, or throws if it's a filesystem session. */
  getDisplay(sessionId: string): DisplaySession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`No active session: ${sessionId}`);
    if (!(session instanceof DisplaySession)) {
      throw new Error("This connection is not a Remote Desktop session");
    }
    return session;
  }

  async disconnect(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    await this.runTeardown(sessionId);
    await session.close();
    logger.info("session-manager", "Disconnected", { sessionId });
    activityLog
      .record("disconnect", `Disconnected from ${session.info.name} (${session.info.host})`)
      .catch((err) => logger.warn("session-manager", "Failed to record activity log entry", err));
  }

  /** True while `sessionId` is a live session. */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  list(): SessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => s.info);
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(all.map((s) => s.close().catch(() => undefined)));
  }
}

export const sessionManager = new SessionManager();
