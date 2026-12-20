import { EventEmitter } from "events";

import { describe, it, expect, vi, beforeEach } from "vitest";

import type { ConnectionProfile, JumpHost } from "@shared/ipc-contract";

vi.mock("electron", () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock("../app-settings-store.js", () => ({
  appSettingsStore: { getPreferences: vi.fn(async () => ({ sessions: { keepaliveSeconds: 0 } })) },
}));

const knownHostsStore = { get: vi.fn(), trust: vi.fn() };
vi.mock("../known-hosts-store.js", () => ({
  knownHostsStore,
  fingerprintKey: vi.fn(() => "fingerprint"),
}));

class FakeSftpClient {
  static instances: FakeSftpClient[] = [];
  static nextConnectError: Error | null = null;
  static nextSftpError: Error | null = null;

  client = {
    forwardOut: vi.fn(),
    forwardIn: vi.fn(),
    unforwardIn: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    emit: vi.fn(),
    removeListener: vi.fn(),
    shell: vi.fn(),
    end: vi.fn(),
    sftp: vi.fn(),
  };
  getConnection: ReturnType<typeof vi.fn>;
  getSftpChannel: ReturnType<typeof vi.fn>;
  cwd = vi.fn().mockResolvedValue("/home/test");
  end = vi.fn().mockResolvedValue(true);

  constructor() {
    const err = FakeSftpClient.nextConnectError;
    FakeSftpClient.nextConnectError = null;
    this.getConnection = err ? vi.fn().mockRejectedValue(err) : vi.fn().mockResolvedValue(undefined);
    const sftpErr = FakeSftpClient.nextSftpError;
    FakeSftpClient.nextSftpError = null;
    this.getSftpChannel = sftpErr ? vi.fn().mockRejectedValue(sftpErr) : vi.fn().mockResolvedValue({});
    FakeSftpClient.instances.push(this);
  }
}
vi.mock("ssh2-sftp-client", () => ({ default: FakeSftpClient }));

// Stands in for the plain ssh2 Client used to authenticate to a jump host
// (separate from SftpClient's own internal `.client`, which the fake above covers).
class FakeJumpClient extends EventEmitter {
  static instances: FakeJumpClient[] = [];
  static forwardOutResult: { stream: unknown } | { error: Error } = { stream: { fake: "sock" } };

  connect = vi.fn(() => {
    queueMicrotask(() => this.emit("ready"));
  });
  forwardOut = vi.fn(
    (
      _srcHost: string,
      _srcPort: number,
      _dstHost: string,
      _dstPort: number,
      cb: (err: Error | undefined, stream: unknown) => void,
    ) => {
      const result = FakeJumpClient.forwardOutResult;
      if ("error" in result) cb(result.error, undefined);
      else cb(undefined, result.stream);
    },
  );
  end = vi.fn();

  constructor() {
    super();
    FakeJumpClient.instances.push(this);
  }
}
vi.mock("ssh2", () => ({ Client: FakeJumpClient }));

const x11 = { findLocalDisplay: vi.fn(async () => null as string | null) };
vi.mock("../x11.js", () => ({
  findLocalDisplay: () => x11.findLocalDisplay(),
  parseDisplay: vi.fn(() => null),
  cookieFor: vi.fn(),
  attachX11Forwarding: vi.fn(),
}));

const { SshSession } = await import("./ssh-session.js");

function makeProfile(overrides: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: "p1",
    name: "test",
    protocol: "sftp",
    host: "target.example.com",
    port: 22,
    username: "root",
    authType: "password",
    tags: [],
    secret: null,
    ...overrides,
  };
}

const JUMP_HOST: JumpHost = {
  host: "bastion.example.com",
  port: 2222,
  username: "jumpuser",
  authType: "password",
  secret: null,
};

describe("SshSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeSftpClient.instances = [];
    FakeSftpClient.nextConnectError = null;
    FakeSftpClient.nextSftpError = null;
    FakeJumpClient.instances = [];
    FakeJumpClient.forwardOutResult = { stream: { fake: "sock" } };
    knownHostsStore.get.mockResolvedValue(null);
  });

  it("connects directly to the target when no jump host is configured", async () => {
    const session = await SshSession.connect("s1", makeProfile(), "pw");

    expect(FakeJumpClient.instances).toHaveLength(0);
    const sftp = FakeSftpClient.instances[0];
    expect(sftp.getConnection).toHaveBeenCalledWith(
      expect.objectContaining({ host: "target.example.com", port: 22, username: "root", password: "pw" }),
    );
    expect(sftp.getConnection.mock.calls[0][0].sock).toBeUndefined();
    expect(session.info.host).toBe("target.example.com");
  });

  it("authenticates to the jump host first, then tunnels the target connection through forwardOut", async () => {
    const profile = makeProfile({ jumpHost: JUMP_HOST });

    await SshSession.connect("s1", profile, "target-pw", "jump-pw");

    expect(FakeJumpClient.instances).toHaveLength(1);
    const jumpClient = FakeJumpClient.instances[0];
    expect(jumpClient.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "bastion.example.com",
        port: 2222,
        username: "jumpuser",
        password: "jump-pw",
      }),
    );
    expect(jumpClient.forwardOut).toHaveBeenCalledWith(
      "127.0.0.1",
      0,
      "target.example.com",
      22,
      expect.any(Function),
    );

    const sftp = FakeSftpClient.instances[0];
    expect(sftp.getConnection).toHaveBeenCalledWith(
      expect.objectContaining({ host: "target.example.com", password: "target-pw", sock: { fake: "sock" } }),
    );
  });

  it("ends the jump-host connection if the target connection then fails", async () => {
    FakeSftpClient.nextConnectError = new Error("target auth failed");
    const profile = makeProfile({ jumpHost: JUMP_HOST });

    await expect(SshSession.connect("s1", profile, "target-pw", "jump-pw")).rejects.toThrow(
      "target auth failed",
    );

    expect(FakeJumpClient.instances[0].end).toHaveBeenCalledTimes(1);
  });

  it("ends the jump-host connection if opening the forwardOut tunnel fails", async () => {
    FakeJumpClient.forwardOutResult = { error: new Error("tunnel refused") };
    const profile = makeProfile({ jumpHost: JUMP_HOST });

    await expect(SshSession.connect("s1", profile, "target-pw", "jump-pw")).rejects.toThrow(
      "tunnel refused",
    );

    expect(FakeJumpClient.instances[0].end).toHaveBeenCalledTimes(1);
    expect(FakeSftpClient.instances[0].getConnection).not.toHaveBeenCalled();
  });

  it("forwardOut/forwardIn/unforwardIn/onTcpConnection delegate to the underlying ssh2 client", async () => {
    const session = await SshSession.connect("s1", makeProfile(), "pw");
    const rawClient = FakeSftpClient.instances[0].client;

    rawClient.forwardOut.mockImplementation(
      (_a: string, _b: number, _c: string, _d: number, cb: (err: undefined, stream: string) => void) =>
        cb(undefined, "the-stream"),
    );
    await expect(session.forwardOut("127.0.0.1", 0, "dest", 80)).resolves.toBe("the-stream");
    expect(rawClient.forwardOut).toHaveBeenCalledWith("127.0.0.1", 0, "dest", 80, expect.any(Function));

    rawClient.forwardIn.mockImplementation((_a: string, _b: number, cb: (err: undefined, port: number) => void) =>
      cb(undefined, 4000),
    );
    await expect(session.forwardIn("0.0.0.0", 0)).resolves.toBe(4000);

    rawClient.unforwardIn.mockImplementation((_a: string, _b: number, cb: (err: undefined) => void) => cb(undefined));
    await expect(session.unforwardIn("0.0.0.0", 4000)).resolves.toBeUndefined();

    const handler = vi.fn();
    const unsubscribe = session.onTcpConnection(handler);
    expect(rawClient.on).toHaveBeenCalledWith("tcp connection", handler);
    unsubscribe();
    expect(rawClient.removeListener).toHaveBeenCalledWith("tcp connection", handler);
  });

  it("close() ends both the SFTP connection and the jump-host connection", async () => {
    const profile = makeProfile({ jumpHost: JUMP_HOST });
    const session = await SshSession.connect("s1", profile, "target-pw", "jump-pw");

    await session.close();

    expect(FakeSftpClient.instances[0].end).toHaveBeenCalledTimes(1);
    expect(FakeJumpClient.instances[0].end).toHaveBeenCalledTimes(1);
  });

  it("close() is a no-op for the jump client when there was no jump host", async () => {
    const session = await SshSession.connect("s1", makeProfile(), "pw");
    await session.close();
    expect(FakeJumpClient.instances).toHaveLength(0);
  });

  it("opens an SSH profile terminal-only when the server has no SFTP subsystem", async () => {
    FakeSftpClient.nextSftpError = new Error("Unable to start subsystem: sftp");
    const session = await SshSession.connect("s1", makeProfile({ protocol: "ssh" }), "pw");

    expect(session.info.kind).toBe("terminal");
    expect(FakeSftpClient.instances[0].cwd).not.toHaveBeenCalled();

    await session.close();
    expect(FakeSftpClient.instances[0].client.end).toHaveBeenCalledTimes(1);
  });

  it("fails an SFTP profile when the server has no SFTP subsystem, and drops the connection", async () => {
    FakeSftpClient.nextSftpError = new Error("Unable to start subsystem: sftp");

    await expect(SshSession.connect("s1", makeProfile({ protocol: "sftp" }), "pw")).rejects.toThrow(
      /doesn't offer SFTP/,
    );
    expect(FakeSftpClient.instances[0].client.end).toHaveBeenCalledTimes(1);
  });

  it("drops the connection if reading the home folder fails after sign-in", async () => {
    const pending = SshSession.connect("s1", makeProfile(), "pw");
    FakeSftpClient.instances[0]?.cwd.mockRejectedValueOnce(new Error("realpath failed"));
    await expect(pending).rejects.toThrow("realpath failed");
    expect(FakeSftpClient.instances[0]!.client.end).toHaveBeenCalledTimes(1);
  });

  it("keeps the session (without X11) if setting up X11 forwarding throws", async () => {
    x11.findLocalDisplay.mockRejectedValueOnce(new Error("launchctl exploded"));
    const session = await SshSession.connect("s1", makeProfile({ x11Forward: true }), "pw");
    expect(session.info.kind).toBe("file");
    expect(FakeSftpClient.instances[0]!.client.end).not.toHaveBeenCalled();
  });

  it("runs each download on its own SFTP channel and closes it afterwards", async () => {
    const session = await SshSession.connect("s1", makeProfile(), "pw");
    const channel = {
      fastGet: vi.fn((_src: string, dst: string, _opts: unknown, cb: (err?: Error) => void) => {
        void import("fs/promises").then((fsp) => fsp.writeFile(dst, "data").then(() => cb()));
      }),
      end: vi.fn(),
    };
    FakeSftpClient.instances[0]!.client.sftp.mockImplementation((cb: (err: undefined, ch: unknown) => void) => cb(undefined, channel));
    const os = await import("os");
    const fsp = await import("fs/promises");
    const pathMod = await import("path");
    const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "nexus-ssh-dl-"));
    try {
      await session.download("/r/f", pathMod.join(dir, "f"), () => {}, new AbortController().signal);
      expect(await fsp.readFile(pathMod.join(dir, "f"), "utf-8")).toBe("data");
      expect(channel.end).toHaveBeenCalled();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
