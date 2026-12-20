import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BrowserWindow } from "electron";
import type { ConnectionProfile, DisplaySessionState } from "@shared/ipc-contract";

const native = vi.hoisted(() => ({
  connect: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  resize: vi.fn(),
  setVisible: vi.fn(),
  sendCtrlAltDel: vi.fn(),
  resolveCertificateTrust: vi.fn(),
  destroy: vi.fn(),
}));
const hosts = vi.hoisted(() => ({ get: vi.fn(), trust: vi.fn() }));

vi.mock("../native-display-host.js", () => ({ nativeDisplayHost: native }));
vi.mock("../known-hosts-store.js", () => ({ knownHostsStore: hosts }));
vi.mock("../../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { DisplaySession } from "./display-session.js";

const profile = {
  id: "p1",
  name: "Win",
  protocol: "rdp",
  host: "win.lan",
  port: 3389,
  username: "me",
} as ConnectionProfile;
const bounds = { x: 0, y: 40, width: 800, height: 600 };

class FakeWindow extends EventEmitter {
  destroyed = false;
  readonly handle = Buffer.alloc(8);
  isDestroyed() {
    return this.destroyed;
  }
  getNativeWindowHandle() {
    return this.handle;
  }
}
const asWindow = (w: FakeWindow) => w as unknown as BrowserWindow;

type NativeStatus = (state: DisplaySessionState, message?: string) => void;
function lastNativeCallbacks() {
  const options = native.connect.mock.calls.at(-1)?.[0] as {
    onStatus: NativeStatus;
    onCertificateVerify: (fp: string) => void;
  };
  return options;
}

describe("DisplaySession", () => {
  let session: DisplaySession;
  let statuses: Array<[DisplaySessionState, string | undefined]>;

  beforeEach(() => {
    vi.clearAllMocks();
    native.connect.mockReturnValue(true);
    native.attach.mockReturnValue(true);
    session = new DisplaySession("s1", profile, "pw");
    statuses = [];
    session.onStatus((state, message) => statuses.push([state, message]));
  });

  it("starts the native session once, hidden until the renderer shows it", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), bounds);
    expect(native.connect).toHaveBeenCalledTimes(1);
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", false);
    expect(statuses).toEqual([["connecting", undefined]]);

    session.connectNative(asWindow(win), bounds);
    expect(native.connect).toHaveBeenCalledTimes(1);
    expect(native.resize).toHaveBeenCalledWith("s1", bounds);
  });

  it("replays the current status to a window that takes the session over, and moves the view there", () => {
    const a = new FakeWindow();
    const b = new FakeWindow();
    session.connectNative(asWindow(a), bounds);
    lastNativeCallbacks().onStatus("connected");
    session.setVisible(true, asWindow(a));

    session.connectNative(asWindow(b), bounds);
    expect(native.attach).toHaveBeenCalledWith("s1", b.handle, bounds);
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", true);
    expect(statuses.at(-1)).toEqual(["connected", undefined]);

    // The old window no longer controls the view…
    session.detachNative(asWindow(a));
    session.resizeNative(bounds, asWindow(a));
    session.setVisible(false, asWindow(a));
    a.emit("close");
    expect(native.detach).not.toHaveBeenCalled();
    expect(native.resize).not.toHaveBeenCalled();
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", true);

    // …and closing the new owner detaches it before the window goes away.
    b.emit("close");
    expect(native.detach).toHaveBeenCalledWith("s1");
  });

  it("re-attaches a detached view to the next window that reports bounds", () => {
    const a = new FakeWindow();
    session.connectNative(asWindow(a), bounds);
    session.detachNative(asWindow(a));
    expect(native.detach).toHaveBeenCalledTimes(1);

    session.resizeNative(bounds, asWindow(a));
    expect(native.attach).toHaveBeenCalledWith("s1", a.handle, bounds);
  });

  it("reports an add-on load failure as an error status instead of throwing", () => {
    native.connect.mockImplementation(() => {
      throw new Error("Remote Desktop isn't available because its native component hasn't been built.");
    });
    expect(() => session.connectNative(asWindow(new FakeWindow()), bounds)).not.toThrow();
    expect(statuses.at(-1)).toEqual([
      "error",
      "Remote Desktop isn't available because its native component hasn't been built.",
    ]);
    session.resizeNative(bounds);
    expect(native.resize).not.toHaveBeenCalled();
  });

  it("stops the connection but stays reusable, ignoring callbacks from the stopped attempt", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), bounds);
    const stale = lastNativeCallbacks();
    session.stopNative();
    expect(native.destroy).toHaveBeenCalledWith("s1");
    expect(statuses.at(-1)).toEqual(["closed", undefined]);

    stale.onStatus("error", "late");
    expect(statuses.at(-1)).toEqual(["closed", undefined]);

    session.connectNative(asWindow(win), bounds);
    expect(native.connect).toHaveBeenCalledTimes(2);
  });

  it("asks for trust on a new certificate, replays the prompt to a new window and stores the answer", async () => {
    hosts.get.mockResolvedValue(null);
    const prompts: unknown[] = [];
    session.onTrustPrompt((event) => prompts.push(event));
    session.connectNative(asWindow(new FakeWindow()), bounds);
    lastNativeCallbacks().onCertificateVerify("AA:BB");
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    session.connectNative(asWindow(new FakeWindow()), bounds);
    expect(prompts).toHaveLength(2);

    await session.resolveTrust(true);
    expect(hosts.trust).toHaveBeenCalledWith("rdp", "win.lan", 3389, "AA:BB");
    expect(native.resolveCertificateTrust).toHaveBeenCalledWith("s1", true);
  });

  it("sends Ctrl+Alt+Del only while connected", () => {
    session.connectNative(asWindow(new FakeWindow()), bounds);
    session.sendCtrlAltDel();
    expect(native.sendCtrlAltDel).not.toHaveBeenCalled();
    lastNativeCallbacks().onStatus("connected");
    session.sendCtrlAltDel();
    expect(native.sendCtrlAltDel).toHaveBeenCalledWith("s1");
  });
});
