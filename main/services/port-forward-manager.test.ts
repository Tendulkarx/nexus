import * as net from "net";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const emitToRenderer = vi.fn();
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer }));

const sessionManager = { getSsh: vi.fn(), has: vi.fn(() => true) };
vi.mock("./session-manager.js", () => ({ sessionManager }));

const { portForwardManager } = await import("./port-forward-manager.js");

/** A minimal net server that echoes back whatever it receives — stands in for a "destination". */
function startEchoServer(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.pipe(socket));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}

function once(emitter: net.Socket, event: string): Promise<unknown> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe("PortForwardManager", () => {
  let echo: { server: net.Server; port: number };

  beforeEach(async () => {
    vi.clearAllMocks();
    echo = await startEchoServer();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => echo.server.close(() => resolve()));
    // Forwards left running across tests would keep ports/listeners alive.
    for (const rule of portForwardManager.list("s1")) {
      await portForwardManager.stop(rule.id);
    }
  });

  it("local forward requires a destination host and port", async () => {
    sessionManager.getSsh.mockReturnValue({ forwardOut: vi.fn() });

    await expect(
      portForwardManager.start({ sessionId: "s1", type: "local", srcPort: 0 }),
    ).rejects.toThrow(/destination/);
  });

  it("local forward: listens locally and tunnels each connection through session.forwardOut to the destination", async () => {
    const fakeSession = {
      forwardOut: vi.fn(async (_srcHost: string, _srcPort: number, dstHost: string, dstPort: number) =>
        net.connect(dstPort, dstHost),
      ),
    };
    sessionManager.getSsh.mockReturnValue(fakeSession);

    const rule = await portForwardManager.start({
      sessionId: "s1",
      type: "local",
      srcPort: 0,
      dstHost: "127.0.0.1",
      dstPort: echo.port,
    });

    expect(rule.state).toBe("listening");
    expect(rule.srcPort).toBeGreaterThan(0);

    const client = net.connect(rule.srcPort, rule.srcHost);
    await once(client, "connect");
    client.write("hello");
    const reply = (await once(client, "data")) as Buffer;
    expect(reply.toString()).toBe("hello");

    expect(fakeSession.forwardOut).toHaveBeenCalledWith(rule.srcHost, rule.srcPort, "127.0.0.1", echo.port);
    expect(rule.connectionCount).toBe(1);
    expect(rule.bytesOut).toBeGreaterThan(0);
    expect(rule.bytesIn).toBeGreaterThan(0);
    expect(emitToRenderer).toHaveBeenCalledWith(
      "portForward:update",
      expect.objectContaining({ rule: expect.objectContaining({ id: rule.id }) }),
    );

    client.destroy();
    await portForwardManager.stop(rule.id);
    expect(portForwardManager.list("s1")).toHaveLength(0);

    // The listener should be torn down — a new connection attempt must fail.
    const rejected = net.connect(rule.srcPort, rule.srcHost);
    await expect(once(rejected, "error")).resolves.toBeTruthy();
  });

  it("remote forward: asks the session to listen, then pipes accepted tcp connections to the destination", async () => {
    let tcpConnectionHandler:
      | ((details: unknown, accept: () => net.Socket, reject: () => void) => void)
      | null = null;

    const tunnelServer = net.createServer();
    await new Promise<void>((resolve) => tunnelServer.listen(0, "127.0.0.1", resolve));
    const tunnelServerSidePromise = new Promise<net.Socket>((resolve) =>
      tunnelServer.once("connection", resolve),
    );
    const tunnelAddress = tunnelServer.address();
    const tunnelPort = typeof tunnelAddress === "object" && tunnelAddress ? tunnelAddress.port : 0;
    const tunnelClientSide = net.connect(tunnelPort, "127.0.0.1");
    const tunnelServerSide = await tunnelServerSidePromise;

    const fakeSession = {
      forwardIn: vi.fn(async (_bindHost: string, bindPort: number) => bindPort || 9999),
      unforwardIn: vi.fn(async () => undefined),
      onTcpConnection: vi.fn((handler: typeof tcpConnectionHandler) => {
        tcpConnectionHandler = handler;
        return () => undefined;
      }),
    };
    sessionManager.getSsh.mockReturnValue(fakeSession);

    const rule = await portForwardManager.start({
      sessionId: "s1",
      type: "remote",
      srcHost: "0.0.0.0",
      srcPort: 9999,
      dstHost: "127.0.0.1",
      dstPort: echo.port,
    });

    expect(fakeSession.forwardIn).toHaveBeenCalledWith("0.0.0.0", 9999);
    expect(rule.state).toBe("listening");
    expect(tcpConnectionHandler).not.toBeNull();

    // Simulate the server notifying us of an inbound forwarded connection.
    tcpConnectionHandler!({ destPort: 9999 }, () => tunnelServerSide, () => undefined);

    tunnelClientSide.write("ping");
    const reply = (await once(tunnelClientSide, "data")) as Buffer;
    expect(reply.toString()).toBe("ping");
    expect(rule.connectionCount).toBe(1);

    await portForwardManager.stop(rule.id);
    expect(fakeSession.unforwardIn).toHaveBeenCalledWith("0.0.0.0", 9999);

    tunnelClientSide.destroy();
  });

  it("closeForSession stops every forward for that session but leaves other sessions' forwards running", async () => {
    const fakeSession = {
      forwardOut: vi.fn(async (_s: string, _p: number, dstHost: string, dstPort: number) =>
        net.connect(dstPort, dstHost),
      ),
    };
    sessionManager.getSsh.mockReturnValue(fakeSession);

    const ruleA = await portForwardManager.start({
      sessionId: "s1",
      type: "local",
      srcPort: 0,
      dstHost: "127.0.0.1",
      dstPort: echo.port,
    });
    const ruleB = await portForwardManager.start({
      sessionId: "s2",
      type: "local",
      srcPort: 0,
      dstHost: "127.0.0.1",
      dstPort: echo.port,
    });

    await portForwardManager.closeForSession("s1");

    expect(portForwardManager.list("s1")).toHaveLength(0);
    expect(portForwardManager.list("s2").map((r) => r.id)).toEqual([ruleB.id]);

    await portForwardManager.stop(ruleA.id);
    await portForwardManager.stop(ruleB.id);
  });

  it("stop() doesn't wait for open tunnelled connections; it closes them", async () => {
    sessionManager.getSsh.mockReturnValue({
      forwardOut: vi.fn(async (_srcHost: string, _srcPort: number, dstHost: string, dstPort: number) =>
        net.connect(dstPort, dstHost),
      ),
    });
    const rule = await portForwardManager.start({
      sessionId: "s1",
      type: "local",
      srcPort: 0,
      dstHost: "127.0.0.1",
      dstPort: echo.port,
    });
    const client = net.connect(rule.srcPort, rule.srcHost);
    await once(client, "connect");
    client.write("x");
    await once(client, "data");

    const closed = once(client, "close");
    await portForwardManager.stop(rule.id); // would hang here if the open connection kept server.close() waiting
    await closed;
  });

  describe("dynamic (SOCKS5)", () => {
    /** Reads exactly n bytes from the socket. */
    function read(socket: net.Socket, n: number): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length >= n) {
            socket.removeListener("data", onData);
            resolve(buf.subarray(0, n));
          }
        };
        socket.on("data", onData);
        socket.once("close", () => reject(new Error(`closed after ${buf.length} of ${n} bytes`)));
      });
    }

    const ipv4Connect = (port: number) => Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 0xff]);

    function fakeSession() {
      return {
        forwardOut: vi.fn(async (_srcHost: string, _srcPort: number, dstHost: string, dstPort: number) =>
          net.connect(dstPort, dstHost),
        ),
      };
    }

    async function startSocks(session: unknown) {
      sessionManager.getSsh.mockReturnValue(session);
      return portForwardManager.start({ sessionId: "s1", type: "dynamic", srcPort: 0 });
    }

    it("listens on 127.0.0.1, negotiates no-auth, CONNECTs through forwardOut and pipes data both ways", async () => {
      const session = fakeSession();
      const rule = await startSocks(session);
      expect(rule).toMatchObject({ state: "listening", srcHost: "127.0.0.1", dstHost: null, dstPort: null });

      const client = net.connect(rule.srcPort, "127.0.0.1");
      await once(client, "connect");
      client.write(Buffer.from([5, 1]));
      client.write(Buffer.from([0])); // greeting split across packets
      expect(await read(client, 2)).toEqual(Buffer.from([5, 0]));
      const request = ipv4Connect(echo.port);
      client.write(request.subarray(0, 3));
      client.write(request.subarray(3));
      expect(await read(client, 10)).toEqual(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      client.write("hello");
      expect((await read(client, 5)).toString()).toBe("hello");

      expect(session.forwardOut).toHaveBeenCalledWith(expect.any(String), expect.any(Number), "127.0.0.1", echo.port);
      expect(rule.connectionCount).toBe(1);
      expect(rule.bytesOut).toBe(5);
      expect(rule.bytesIn).toBe(5);

      const closed = once(client, "close");
      await portForwardManager.stop(rule.id); // closes the open SOCKS connection instead of hanging
      await closed;
    });

    it("handles a client that sends greeting, request and data at once without waiting", async () => {
      const rule = await startSocks(fakeSession());
      const client = net.connect(rule.srcPort, "127.0.0.1");
      await once(client, "connect");
      client.write(Buffer.concat([Buffer.from([5, 1, 0]), ipv4Connect(echo.port), Buffer.from("early")]));
      expect(await read(client, 2 + 10 + 5)).toEqual(
        Buffer.concat([Buffer.from([5, 0]), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from("early")]),
      );
      client.destroy();
    });

    it("replies 'connection refused' when the server can't reach the destination, then closes", async () => {
      const session = {
        forwardOut: vi.fn(async () => {
          throw Object.assign(new Error("(SSH) Channel open failure: Connection refused"), { reason: 2 });
        }),
      };
      const rule = await startSocks(session);
      const client = net.connect(rule.srcPort, "127.0.0.1");
      await once(client, "connect");
      client.write(Buffer.concat([Buffer.from([5, 1, 0]), ipv4Connect(9)]));
      const reply = await read(client, 12);
      expect(reply[3]).toBe(5); // REP = connection refused
      await once(client, "close");
      expect(rule.connectionCount).toBe(0);
    });

    it("refuses BIND with 'command not supported' and doesn't open a channel", async () => {
      const session = fakeSession();
      const rule = await startSocks(session);
      const client = net.connect(rule.srcPort, "127.0.0.1");
      await once(client, "connect");
      client.write(Buffer.from([5, 1, 0, 5, 2, 0, 1, 127, 0, 0, 1, 0, 80]));
      const reply = await read(client, 12);
      expect(reply[3]).toBe(7);
      await once(client, "close");
      expect(session.forwardOut).not.toHaveBeenCalled();
    });
  });

  describe("start options and races", () => {
    let blocker: net.Server;
    let busyPort: number;
    beforeEach(async () => {
      blocker = net.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      busyPort = (blocker.address() as net.AddressInfo).port;
    });
    afterEach(async () => {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    });

    it("throws when the port is taken; with keepOnError keeps the rule in state 'error' and announces it", async () => {
      sessionManager.getSsh.mockReturnValue({ forwardOut: vi.fn() });
      await expect(portForwardManager.start({ sessionId: "s1", type: "dynamic", srcPort: busyPort })).rejects.toThrow(/EADDRINUSE/);
      expect(portForwardManager.list("s1")).toHaveLength(0);

      const rule = await portForwardManager.start({ sessionId: "s1", type: "dynamic", srcPort: busyPort }, { keepOnError: true });
      expect(rule.state).toBe("error");
      expect(rule.error).toMatch(/EADDRINUSE/);
      expect(portForwardManager.list("s1").map((r) => r.id)).toEqual([rule.id]);
      expect(emitToRenderer).toHaveBeenCalledWith("portForward:update", { rule });
    });

    it("keepOnError still throws when there is no such session", async () => {
      sessionManager.getSsh.mockImplementation(() => {
        throw new Error("No active session: s1");
      });
      await expect(
        portForwardManager.start({ sessionId: "s1", type: "dynamic", srcPort: 0 }, { keepOnError: true }),
      ).rejects.toThrow(/No active session/);
      expect(portForwardManager.list("s1")).toHaveLength(0);
    });

    it("tears the listener down if the session closed while the forward was starting", async () => {
      sessionManager.getSsh.mockReturnValue({ forwardOut: vi.fn() });
      sessionManager.has.mockReturnValueOnce(false);
      await expect(portForwardManager.start({ sessionId: "s1", type: "dynamic", srcPort: 0 })).rejects.toThrow(/closed before/);
      expect(portForwardManager.list("s1")).toHaveLength(0);
    });
  });
});
