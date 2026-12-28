import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BrowserWindow } from "electron";
import type { DesktopSize } from "@shared/display-resolution";
import type { ConnectionProfile, DisplayDesktopEvent, DisplaySessionState } from "@shared/ipc-contract";
import type { NativeDesktopReport } from "../native-display-host.js";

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
const at = { bounds, scaleFactor: 2 };
const fitted = { width: 800, height: 600, scalePercent: 100 };

class FakeWindow extends EventEmitter {
  destroyed = false;
  readonly handle = Buffer.alloc(8);
  focused = true;
  readonly webContents = { focus: vi.fn() };
  isFocused() {
    return this.focused;
  }
  getContentSize() {
    return [1400, 900];
  }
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
    onCertificateVerify: (fp: string, promptId: number) => void;
    onDesktop: (report: NativeDesktopReport) => void;
    desktop: DesktopSize;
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
    native.resolveCertificateTrust.mockReturnValue(true);
    session = new DisplaySession("s1", profile, "pw");
    statuses = [];
    session.onStatus((state, message) => statuses.push([state, message]));
  });

  it("starts the native session once, hidden until the renderer shows it", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), at);
    expect(native.connect).toHaveBeenCalledTimes(1);
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", false, false);
    expect(statuses).toEqual([["connecting", undefined]]);

    session.connectNative(asWindow(win), at);
    expect(native.connect).toHaveBeenCalledTimes(1);
    expect(native.resize).toHaveBeenCalledWith("s1", bounds, fitted);
  });

  it("replays the current status to a window that takes the session over, and moves the view there", () => {
    const a = new FakeWindow();
    const b = new FakeWindow();
    session.connectNative(asWindow(a), at);
    lastNativeCallbacks().onStatus("connected");
    session.setVisible(true, asWindow(a));

    session.connectNative(asWindow(b), at);
    expect(native.attach).toHaveBeenCalledWith("s1", b.handle, bounds, fitted);
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", true, false);
    expect(statuses.at(-1)).toEqual(["connected", undefined]);

    // The old window no longer controls the view…
    session.detachNative(asWindow(a));
    session.resizeNative(at, asWindow(a));
    session.setVisible(false, asWindow(a));
    a.emit("close");
    expect(native.detach).not.toHaveBeenCalled();
    expect(native.resize).not.toHaveBeenCalled();
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", true, false);

    // …and closing the new owner detaches it before the window goes away.
    b.emit("close");
    expect(native.detach).toHaveBeenCalledWith("s1");
  });

  it("re-attaches a detached view to the next window that reports bounds", () => {
    const a = new FakeWindow();
    session.connectNative(asWindow(a), at);
    session.detachNative(asWindow(a));
    expect(native.detach).toHaveBeenCalledTimes(1);

    session.resizeNative(at, asWindow(a));
    expect(native.attach).toHaveBeenCalledWith("s1", a.handle, bounds, fitted);
  });

  it("reports an add-on load failure as an error status instead of throwing", () => {
    native.connect.mockImplementation(() => {
      throw new Error("Remote Desktop isn't available because its native component hasn't been built.");
    });
    expect(() => session.connectNative(asWindow(new FakeWindow()), at)).not.toThrow();
    expect(statuses.at(-1)).toEqual([
      "error",
      "Remote Desktop isn't available because its native component hasn't been built.",
    ]);
    session.resizeNative(at);
    expect(native.resize).not.toHaveBeenCalled();
  });

  it("stops the connection but stays reusable, ignoring callbacks from the stopped attempt", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), at);
    const stale = lastNativeCallbacks();
    session.stopNative();
    expect(native.destroy).toHaveBeenCalledWith("s1");
    expect(statuses.at(-1)).toEqual(["closed", undefined]);

    stale.onStatus("error", "late");
    expect(statuses.at(-1)).toEqual(["closed", undefined]);

    session.connectNative(asWindow(win), at);
    expect(native.connect).toHaveBeenCalledTimes(2);
  });

  it("asks for trust on a new certificate, replays the prompt to a new window and stores the answer", async () => {
    hosts.get.mockResolvedValue(null);
    const prompts: Array<{ promptId: string }> = [];
    session.onTrustPrompt((event) => prompts.push(event));
    session.connectNative(asWindow(new FakeWindow()), at);
    lastNativeCallbacks().onCertificateVerify("AA:BB", 7);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    session.connectNative(asWindow(new FakeWindow()), at);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual(prompts[0]);

    await session.resolveTrust(prompts[0].promptId, true);
    expect(hosts.trust).toHaveBeenCalledWith("rdp", "win.lan", 3389, "AA:BB");
    expect(native.resolveCertificateTrust).toHaveBeenCalledWith("s1", 7, true);
  });

  it("sends Ctrl+Alt+Del only while connected", () => {
    session.connectNative(asWindow(new FakeWindow()), at);
    session.sendCtrlAltDel();
    expect(native.sendCtrlAltDel).not.toHaveBeenCalled();
    lastNativeCallbacks().onStatus("connected");
    session.sendCtrlAltDel();
    expect(native.sendCtrlAltDel).toHaveBeenCalledWith("s1");
  });

  it("restarts in one step: a new connection, no closed status, nothing from the old one", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), at);
    const stale = lastNativeCallbacks();
    stale.onStatus("connected");
    session.connectNative(asWindow(win), at, { restart: true });
    expect(native.destroy).toHaveBeenCalledTimes(1);
    expect(native.connect).toHaveBeenCalledTimes(2);
    expect(statuses.map(([state]) => state)).toEqual(["connecting", "connected", "connecting"]);

    const desktops: Array<Omit<DisplayDesktopEvent, "sessionId">> = [];
    session.onDesktop((d) => desktops.push(d));
    stale.onStatus("error", "late");
    stale.onDesktop(report("unsupported", fitted));
    expect(statuses).toHaveLength(3);
    expect(desktops).toEqual([]);
  });

  it("ignores a trust answer meant for a stopped attempt", async () => {
    hosts.get.mockResolvedValue(null);
    const win = new FakeWindow();
    const prompted = vi.fn<(event: { promptId: string }) => void>();
    session.onTrustPrompt(prompted);
    session.connectNative(asWindow(win), at);
    lastNativeCallbacks().onCertificateVerify("AA", 7);
    await vi.waitFor(() => expect(prompted).toHaveBeenCalled());

    // Restarted before the answer arrives: the new attempt has shown no prompt yet.
    session.connectNative(asWindow(win), at, { restart: true });
    await session.resolveTrust(prompted.mock.calls[0][0].promptId, true);
    expect(hosts.trust).not.toHaveBeenCalled();
    expect(native.resolveCertificateTrust).not.toHaveBeenCalled();
  });

  it("ignores a trust answer whose attempt is replaced while it is being saved", async () => {
    hosts.get.mockResolvedValue(null);
    let saved = () => {};
    hosts.trust.mockReturnValueOnce(new Promise<void>((resolve) => (saved = resolve)));
    const win = new FakeWindow();
    const prompted = vi.fn<(event: { promptId: string }) => void>();
    session.onTrustPrompt(prompted);
    session.connectNative(asWindow(win), at);
    lastNativeCallbacks().onCertificateVerify("AA", 7);
    await vi.waitFor(() => expect(prompted).toHaveBeenCalled());
    const answer = session.resolveTrust(prompted.mock.calls[0][0].promptId, true);
    session.connectNative(asWindow(win), at, { restart: true });
    saved();
    await answer;
    expect(native.resolveCertificateTrust).not.toHaveBeenCalled();
  });

  it("ignores a late answer even when the next attempt is showing a prompt of its own", async () => {
    hosts.get.mockResolvedValue(null);
    const win = new FakeWindow();
    const prompts: Array<{ promptId: string; fingerprint: string }> = [];
    session.onTrustPrompt((event) => prompts.push(event));
    session.connectNative(asWindow(win), at);
    lastNativeCallbacks().onCertificateVerify("AA", 7);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    session.connectNative(asWindow(win), at, { restart: true });
    lastNativeCallbacks().onCertificateVerify("EVIL", 8);
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1].promptId).not.toBe(prompts[0].promptId);

    await session.resolveTrust(prompts[0].promptId, true);
    expect(hosts.trust).not.toHaveBeenCalled();
    expect(native.resolveCertificateTrust).not.toHaveBeenCalled();

    // The prompt that is showing still works, once.
    await session.resolveTrust(prompts[1].promptId, false);
    await session.resolveTrust(prompts[1].promptId, true);
    expect(native.resolveCertificateTrust.mock.calls).toEqual([["s1", 8, false]]);
    expect(hosts.trust).not.toHaveBeenCalled();
  });

  it("refuses the connection, and says so, when the trusted certificate can't be saved", async () => {
    hosts.get.mockResolvedValue(null);
    hosts.trust.mockRejectedValueOnce(new Error("disk full"));
    const prompted = vi.fn<(event: { promptId: string }) => void>();
    session.onTrustPrompt(prompted);
    session.connectNative(asWindow(new FakeWindow()), at);
    lastNativeCallbacks().onCertificateVerify("AA", 7);
    await vi.waitFor(() => expect(prompted).toHaveBeenCalled());
    await expect(session.resolveTrust(prompted.mock.calls[0][0].promptId, true)).rejects.toThrow("disk full");
    expect(native.resolveCertificateTrust).toHaveBeenCalledWith("s1", 7, false);
  });

  it("shows why the native side refused to start, though that arrives after the refusal", () => {
    native.connect.mockReturnValue(false);
    session.connectNative(asWindow(new FakeWindow()), at);
    lastNativeCallbacks().onStatus("error", "No native window handle");
    expect(statuses.at(-1)).toEqual(["error", "No native window handle"]);
  });

  it("hands the keyboard to the page when the view that had it goes, but only in the focused window", () => {
    const win = new FakeWindow();
    session.connectNative(asWindow(win), at);
    session.setVisible(true, asWindow(win), true);
    expect(native.setVisible).toHaveBeenLastCalledWith("s1", true, true);
    expect(win.webContents.focus).not.toHaveBeenCalled();

    native.setVisible.mockReturnValueOnce(true);
    session.setVisible(false, asWindow(win));
    expect(win.webContents.focus).toHaveBeenCalledTimes(1);

    win.focused = false;
    native.destroy.mockReturnValueOnce(true);
    session.stopNative();
    expect(win.webContents.focus).toHaveBeenCalledTimes(1);
  });

  describe("resolution", () => {
    let desktops: Array<Omit<DisplayDesktopEvent, "sessionId">>;
    beforeEach(() => {
      desktops = [];
      session.onDesktop((d) => desktops.push(d));
    });

    it("connects at the chosen size and keeps the session's own choice afterwards", () => {
      const win = new FakeWindow();
      session.connectNative(asWindow(win), at, { resolution: "fit-retina" });
      expect(lastNativeCallbacks().desktop).toEqual({ width: 1600, height: 1200, scalePercent: 200 });

      session.setResolution("1920x1080");
      const fixed = { width: 1920, height: 1080, scalePercent: 100 };
      expect(native.resize).toHaveBeenLastCalledWith("s1", bounds, fixed);
      session.connectNative(asWindow(win), at, { resolution: "fit", restart: true });
      expect(lastNativeCallbacks().desktop).toEqual(fixed);
    });

    it("uses the window's size for a pane that isn't shown yet, then the pane's", () => {
      const win = new FakeWindow();
      const hidden = { bounds: { x: 0, y: 0, width: 0, height: 0 }, scaleFactor: 1 };
      session.connectNative(asWindow(win), hidden);
      expect(lastNativeCallbacks().desktop).toEqual({ width: 1400, height: 900, scalePercent: 100 });
      session.resizeNative(at, asWindow(win));
      expect(native.resize).toHaveBeenLastCalledWith("s1", bounds, fitted);
      // Hidden again (taken over from another window): the desktop keeps its size.
      session.connectNative(asWindow(win), hidden);
      expect(native.resize).toHaveBeenLastCalledWith("s1", hidden.bounds, fitted);
    });

    it("passes on the latest size while still connecting, and forgets the last attempt's problem on a restart", () => {
      const win = new FakeWindow();
      session.connectNative(asWindow(win), at);
      session.setResolution("1280x720");
      session.setResolution("1920x1080");
      const wanted = { width: 1920, height: 1080, scalePercent: 100 };
      expect(native.resize).toHaveBeenLastCalledWith("s1", bounds, wanted);
      lastNativeCallbacks().onDesktop(report("unsupported", wanted));
      expect(desktops.at(-1)).toMatchObject({ problem: "unsupported" });

      session.connectNative(asWindow(win), at, { restart: true });
      session.setResolution("1920x1080");
      expect(desktops.at(-1)).toMatchObject({ width: null, problem: null });
    });

    it("reports the real size and any problem, but not a problem with an earlier choice", () => {
      session.connectNative(asWindow(new FakeWindow()), at);
      const { onDesktop } = lastNativeCallbacks();
      onDesktop(report("unsupported", fitted));
      expect(desktops.at(-1)).toEqual({ resolution: "fit", width: 1024, height: 768, problem: "unsupported" });

      session.setResolution("1920x1080");
      expect(desktops.at(-1)).toMatchObject({ resolution: "1920x1080", problem: null });
      onDesktop(report("notApplied", fitted));
      expect(desktops.at(-1)).toMatchObject({ width: 1024, problem: null });
      onDesktop(report("notApplied", { width: 1920, height: 1080, scalePercent: 100 }));
      expect(desktops.at(-1)).toMatchObject({ problem: "notApplied" });

      // Away and back before the native side noticed: it has nothing new to report, so the problem stands.
      session.setResolution("1280x720");
      expect(desktops.at(-1)).toMatchObject({ problem: null });
      session.setResolution("1920x1080");
      expect(desktops.at(-1)).toMatchObject({ problem: "notApplied" });

      // A window taking over is told where things stand.
      session.connectNative(asWindow(new FakeWindow()), at);
      expect(desktops.at(-1)).toMatchObject({ resolution: "1920x1080", width: 1024 });
    });
  });
});

function report(outcome: NativeDesktopReport["outcome"], requested: DesktopSize): NativeDesktopReport {
  return {
    width: 1024,
    height: 768,
    outcome,
    requestedWidth: requested.width,
    requestedHeight: requested.height,
    requestedScalePercent: requested.scalePercent,
  };
}
