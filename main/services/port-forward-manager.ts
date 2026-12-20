/**
 * Manages per-session SSH port-forwarding rules over an already-open
 * SshSession: local (-L) and remote (-R) TCP forwards, and dynamic (-D)
 * forwards — a local SOCKS5 proxy (socks5.ts parses its handshake) that opens
 * each requested destination with forwardOut.
 */
import * as net from "net";
import { randomUUID } from "crypto";

import { logger } from "../logger.js";

import { emitToRenderer } from "./ipc-emitter.js";
import { sessionManager } from "./session-manager.js";
import { buildReply, parseGreeting, parseRequest, Reply, replyForForwardError } from "./socks5.js";
import type { SshSession } from "./sessions/ssh-session.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { PortForwardRule, PortForwardStartRequest, PortForwardUpdateEvent } from "@shared/ipc-contract";
import type { AcceptConnection, ClientChannel, RejectConnection, TcpConnectionDetails } from "ssh2";

/** A client that hasn't finished its SOCKS handshake by then is dropped. */
const SOCKS_HANDSHAKE_TIMEOUT_MS = 30_000;

export interface StartOptions {
  /**
   * Keep a forward that failed to start in the list, in state "error" with
   * the reason (and announce it with portForward:update), instead of only
   * throwing. Used for saved tunnels started automatically, where no caller
   * is waiting to show the error.
   */
  keepOnError?: boolean;
}

interface ManagedForward {
  rule: PortForwardRule;
  /** Tears down the listener/forward; safe to call once. */
  cleanup: () => Promise<void>;
}

export class PortForwardManager {
  private forwards = new Map<string, ManagedForward>();

  async start(request: PortForwardStartRequest, options: StartOptions = {}): Promise<PortForwardRule> {
    const rule: PortForwardRule = {
      id: randomUUID(),
      sessionId: request.sessionId,
      type: request.type,
      srcHost: request.srcHost || "127.0.0.1",
      srcPort: request.srcPort,
      dstHost: request.type === "dynamic" ? null : (request.dstHost ?? null),
      dstPort: request.type === "dynamic" ? null : (request.dstPort ?? null),
      state: "starting",
      error: null,
      connectionCount: 0,
      bytesIn: 0,
      bytesOut: 0,
    };

    // No session (or not an SSH one) is always an error: there is nothing to keep a failed rule for.
    const session = sessionManager.getSsh(request.sessionId);
    let cleanup: () => Promise<void>;
    try {
      if (request.type === "local") {
        cleanup = await this.startLocal(session, rule);
      } else if (request.type === "remote") {
        cleanup = await this.startRemote(session, rule);
      } else {
        cleanup = await this.startDynamic(session, rule);
      }
    } catch (err) {
      if (!options.keepOnError) throw err;
      rule.state = "error";
      rule.error = err instanceof Error ? err.message : String(err);
      this.forwards.set(rule.id, { rule, cleanup: async () => undefined });
      this.emitUpdate(rule);
      logger.warn("port-forward", "Forward failed to start", { id: rule.id, type: rule.type, error: rule.error });
      return rule;
    }

    // The session ended while this was starting (its teardown already ran): don't leave a listener behind.
    if (!sessionManager.has(request.sessionId)) {
      await cleanup().catch(() => undefined);
      throw new Error("The session closed before the forward started");
    }

    rule.state = "listening";
    this.forwards.set(rule.id, { rule, cleanup });
    this.emitUpdate(rule);
    logger.info("port-forward", "Started forward", { id: rule.id, type: rule.type, sessionId: rule.sessionId });
    return rule;
  }

  async stop(id: string): Promise<void> {
    const managed = this.forwards.get(id);
    if (!managed) return;
    this.forwards.delete(id);
    managed.rule.state = "stopped";
    try {
      await managed.cleanup();
    } catch (err) {
      logger.error("port-forward", "Error stopping forward", err);
    }
    this.emitUpdate(managed.rule);
    logger.info("port-forward", "Stopped forward", { id });
  }

  list(sessionId: string): PortForwardRule[] {
    return Array.from(this.forwards.values())
      .map((m) => m.rule)
      .filter((rule) => rule.sessionId === sessionId);
  }

  /** Called on session disconnect so its forwards don't outlive the connection. */
  async closeForSession(sessionId: string): Promise<void> {
    const ids = Array.from(this.forwards.values())
      .filter((m) => m.rule.sessionId === sessionId)
      .map((m) => m.rule.id);
    await Promise.all(ids.map((id) => this.stop(id)));
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.forwards.keys());
    await Promise.all(ids.map((id) => this.stop(id)));
  }

  private async startLocal(session: SshSession, rule: PortForwardRule): Promise<() => Promise<void>> {
    if (!rule.dstHost || !rule.dstPort) {
      throw new Error("Local forward requires a destination host and port");
    }
    const dstHost = rule.dstHost;
    const dstPort = rule.dstPort;

    // server.close() only calls back once every accepted connection has
    // ended, and tunnelled connections stay open until a side hangs up — so
    // without destroying them, stopping a forward (and session:disconnect,
    // which awaits it) could hang indefinitely.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      session
        .forwardOut(rule.srcHost, rule.srcPort, dstHost, dstPort)
        .then((channel) => this.pipe(rule, channel, socket))
        .catch((err) => {
          logger.error("port-forward", "Failed to open forwarded channel", err);
          socket.destroy();
        });
    });

    await this.listen(server, rule);

    return () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
  }

  /**
   * A SOCKS5 proxy on srcHost:srcPort. Each client says where it wants to go
   * (socks5.ts); that destination is opened with forwardOut through the
   * session and the two are piped like a local forward.
   */
  private async startDynamic(session: SshSession, rule: PortForwardRule): Promise<() => Promise<void>> {
    // As for local forwards: server.close() waits for every connection, so stop() destroys them.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      this.handleSocksClient(session, rule, socket);
    });
    await this.listen(server, rule);
    return () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
  }

  private handleSocksClient(session: SshSession, rule: PortForwardRule, socket: net.Socket): void {
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "request" = "greeting";
    const timer = setTimeout(() => socket.destroy(), SOCKS_HANDSHAKE_TIMEOUT_MS);
    socket.once("close", () => clearTimeout(timer));

    const refuse = (reply: Buffer | null, reason: string) => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      logger.warn("port-forward", "SOCKS client refused", { id: rule.id, reason });
      if (reply) socket.end(reply);
      else socket.destroy();
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        const greeting = parseGreeting(buffer);
        if (greeting.status === "incomplete") return;
        if (greeting.status === "error") return refuse(greeting.reply, greeting.reason);
        socket.write(greeting.reply);
        buffer = buffer.subarray(greeting.consumed);
        stage = "request";
      }
      const request = parseRequest(buffer);
      if (request.status === "incomplete") return;
      if (request.status === "error") return refuse(request.reply, request.reason);

      // Anything after the request (a client that doesn't wait for the reply) goes through once connected.
      const early = buffer.subarray(request.consumed);
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.pause();
      session
        .forwardOut(socket.remoteAddress ?? "127.0.0.1", socket.remotePort ?? 0, request.host, request.port)
        .then((channel) => {
          if (socket.destroyed) {
            channel.destroy();
            return;
          }
          socket.write(buildReply(Reply.succeeded));
          if (early.length > 0) {
            rule.bytesOut += early.length;
            channel.write(early);
          }
          this.pipe(rule, channel, socket);
        })
        .catch((err) => {
          logger.warn("port-forward", "SOCKS destination couldn't be opened", {
            id: rule.id,
            host: request.host,
            port: request.port,
            error: err instanceof Error ? err.message : String(err),
          });
          if (!socket.destroyed) socket.end(buildReply(replyForForwardError(err)));
        });
    };
    socket.on("data", onData);
  }

  private listen(server: net.Server, rule: PortForwardRule): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(rule.srcPort, rule.srcHost, () => {
        server.removeListener("error", reject);
        // srcPort may have been 0 (pick any free port) — reflect what actually bound.
        const address = server.address();
        if (address && typeof address === "object") rule.srcPort = address.port;
        resolve();
      });
    });
  }

  private async startRemote(session: SshSession, rule: PortForwardRule): Promise<() => Promise<void>> {
    if (!rule.dstHost || !rule.dstPort) {
      throw new Error("Remote forward requires a destination host and port");
    }
    const dstHost = rule.dstHost;
    const dstPort = rule.dstPort;

    const remoteSockets = new Set<net.Socket>();
    const boundPort = await session.forwardIn(rule.srcHost, rule.srcPort);
    rule.srcPort = boundPort || rule.srcPort;

    const handler = (
      details: TcpConnectionDetails,
      accept: AcceptConnection<ClientChannel>,
      reject: RejectConnection,
    ) => {
      if (details.destPort !== rule.srcPort) {
        reject();
        return;
      }
      const channel = accept();
      const socket = net.connect(dstPort, dstHost);
      remoteSockets.add(socket);
      socket.once("close", () => remoteSockets.delete(socket));
      socket.once("error", () => channel.close());
      channel.once("error", () => socket.destroy());
      this.pipe(rule, channel, socket);
    };
    const unsubscribe = session.onTcpConnection(handler);

    return async () => {
      unsubscribe();
      // Destroying the local end also closes its SSH channel (see pipe()).
      for (const socket of remoteSockets) socket.destroy();
      remoteSockets.clear();
      await session.unforwardIn(rule.srcHost, rule.srcPort).catch(() => undefined);
    };
  }

  /** Cross-pipes a forwarded SSH channel and a local TCP socket, tracking bytes/connection count. */
  private pipe(rule: PortForwardRule, channel: ClientChannel, socket: net.Socket): void {
    rule.connectionCount += 1;
    this.emitUpdate(rule);

    channel.pipe(socket);
    socket.pipe(channel);
    channel.on("data", (chunk: Buffer) => {
      rule.bytesIn += chunk.length;
    });
    socket.on("data", (chunk: Buffer) => {
      rule.bytesOut += chunk.length;
    });

    let closed = false;
    const onClose = () => {
      if (closed) return;
      closed = true;
      channel.destroy();
      socket.destroy();
      this.emitUpdate(rule);
    };
    channel.once("close", onClose);
    socket.once("close", onClose);
    channel.once("error", onClose);
    socket.once("error", onClose);
  }

  private emitUpdate(rule: PortForwardRule): void {
    emitToRenderer(IPC.portForward.update, { rule } satisfies PortForwardUpdateEvent);
  }
}

export const portForwardManager = new PortForwardManager();
