import { createHash } from "crypto";

import { describe, it, expect, vi, beforeEach } from "vitest";

const showMessageBox = vi.fn();
const getFocusedWindow = vi.fn(() => null as unknown);
vi.mock("electron", () => ({ dialog: { showMessageBox }, BrowserWindow: { getFocusedWindow } }));

const knownHostsStore = { get: vi.fn(), trust: vi.fn() };
vi.mock("../known-hosts-store.js", () => ({
  knownHostsStore,
  fingerprintKey: (key: Buffer) => createHash("sha256").update(key).digest("base64"),
}));
vi.mock("../app-settings-store.js", () => ({ appSettingsStore: {} }));
vi.mock("ssh2", () => ({ Client: class {} }));

const readOpenSshKnownHosts = vi.fn();
vi.mock("../openssh-known-hosts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../openssh-known-hosts.js")>()),
  readOpenSshKnownHosts,
}));

const { verifyHostKey, pauseHandshakeTimeout } = await import("./ssh-connect.js");
const { parseKnownHosts, openSshFingerprint } = await import("../openssh-known-hosts.js");

function blob(type: string, fill: number): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(typeBuf.length);
  return Buffer.concat([len, typeBuf, Buffer.alloc(32, fill)]);
}
const KEY = blob("ssh-ed25519", 1);
const OTHER = blob("ssh-ed25519", 2);
const fp = (key: Buffer) => createHash("sha256").update(key).digest("base64");

describe("verifyHostKey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    knownHostsStore.get.mockResolvedValue(null);
    knownHostsStore.trust.mockResolvedValue(undefined);
    readOpenSshKnownHosts.mockResolvedValue([]);
    getFocusedWindow.mockReturnValue(null);
  });

  it("accepts a key Nexus already trusts without asking", async () => {
    knownHostsStore.get.mockResolvedValue(fp(KEY));
    expect(await verifyHostKey("h", 22, KEY)).toBe(true);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it("trusts and stores a key that ~/.ssh/known_hosts lists, without asking", async () => {
    readOpenSshKnownHosts.mockResolvedValue(parseKnownHosts(`h ssh-ed25519 ${KEY.toString("base64")}`));
    expect(await verifyHostKey("h", 22, KEY)).toBe(true);
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(knownHostsStore.trust).toHaveBeenCalledWith("ssh", "h", 22, fp(KEY));
  });

  it("asks on first use, showing the type and fingerprint, defaulting to Cancel", async () => {
    showMessageBox.mockResolvedValue({ response: 0 });
    const onPrompt = vi.fn();
    expect(await verifyHostKey("h", 22, KEY, onPrompt)).toBe(false);
    expect(onPrompt).toHaveBeenCalledOnce();
    const options = showMessageBox.mock.calls[0][0];
    expect(options).toMatchObject({ buttons: ["Cancel", "Connect"], defaultId: 0, cancelId: 0 });
    expect(options.detail).toContain("ssh-ed25519");
    expect(options.detail).toContain(openSshFingerprint(KEY));
    expect(knownHostsStore.trust).not.toHaveBeenCalled();
  });

  it("stores the key when the user chooses Connect", async () => {
    showMessageBox.mockResolvedValue({ response: 1 });
    expect(await verifyHostKey("h", 2222, KEY)).toBe(true);
    expect(knownHostsStore.trust).toHaveBeenCalledWith("ssh", "h", 2222, fp(KEY));
  });

  it("opens the dialog as a sheet on the focused window", async () => {
    const win = { isDestroyed: () => false };
    getFocusedWindow.mockReturnValue(win);
    showMessageBox.mockResolvedValue({ response: 0 });
    await verifyHostKey("h", 22, KEY);
    expect(showMessageBox.mock.calls[0][0]).toBe(win);
  });

  it("warns with both fingerprints when Nexus's stored key differs", async () => {
    knownHostsStore.get.mockResolvedValue(fp(OTHER));
    showMessageBox.mockResolvedValue({ response: 0 });
    expect(await verifyHostKey("h", 22, KEY)).toBe(false);
    const options = showMessageBox.mock.calls[0][0];
    expect(options.title).toBe("Host Key Changed");
    expect(options.detail).toContain(openSshFingerprint(OTHER));
    expect(options.detail).toContain(openSshFingerprint(KEY));
    expect(options).toMatchObject({ defaultId: 0, cancelId: 0 });
  });

  it("treats a different key in ~/.ssh/known_hosts as changed", async () => {
    readOpenSshKnownHosts.mockResolvedValue(parseKnownHosts(`h ssh-ed25519 ${OTHER.toString("base64")}`));
    showMessageBox.mockResolvedValue({ response: 1 });
    expect(await verifyHostKey("h", 22, KEY)).toBe(true);
    const options = showMessageBox.mock.calls[0][0];
    expect(options.title).toBe("Host Key Changed");
    expect(options.detail).toContain(openSshFingerprint(OTHER));
    expect(knownHostsStore.trust).toHaveBeenCalledWith("ssh", "h", 22, fp(KEY));
  });
});

describe("pauseHandshakeTimeout", () => {
  it("clears ssh2's ready timer", () => {
    vi.useFakeTimers();
    const fired = vi.fn();
    const client = { _readyTimeout: setTimeout(fired, 1000) };
    pauseHandshakeTimeout(client as never);
    vi.advanceTimersByTime(2000);
    expect(fired).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
