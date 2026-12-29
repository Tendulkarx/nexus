/**
 * An RDP "display" session — unlike SshSession/FtpSession (which are
 * filesystem-shaped: list/mkdir/rename/delete/upload/download), a display
 * session's pixels are rendered by a native macOS view composited directly
 * into the BrowserWindow (see native-display-host.ts), not by anything the
 * renderer draws. This class tracks the connection profile/credentials and
 * proxies the connect/attach/resize/close lifecycle to that native layer.
 *
 * Window binding: the native view lives in exactly one window at a time (the
 * "owner"). display:connect from any window makes it the owner (moving the
 * live view there — pop-out and return); resize/visibility/detach requests
 * from any other window are ignored, so a pane that hasn't unmounted yet in
 * the old window can't pull the view back. When the owner window starts to
 * close, the view is detached before the window is freed; the connection
 * keeps running and the next owner re-attaches it.
 *
 * Deliberately NOT a BaseSession subclass — BaseSession's abstract methods
 * are all filesystem operations that have no meaning for a remote desktop.
 */
import type { BrowserWindow } from "electron";

import { logger } from "../../logger.js";
import { knownHostsStore } from "../known-hosts-store.js";
import { nativeDisplayHost, type NativeDesktopReport } from "../native-display-host.js";
import {
  desktopSizeFor,
  type DesktopSize,
  type DisplayResolution,
} from "../../../renderer/shared/display-resolution.js";

import type { ConnectionProfile } from "@shared/ipc-contract";
import type {
  DisplayBounds,
  DisplayDesktopEvent,
  DisplaySessionState,
  DisplayTrustPromptEvent,
  SessionInfo,
} from "@shared/ipc-contract";

type TrustPrompt = Omit<DisplayTrustPromptEvent, "sessionId">;
type DesktopState = Omit<DisplayDesktopEvent, "sessionId">;

/** Where the view goes: the pane's bounds and its display's device pixels per point. */
export interface DisplayPlacement {
  bounds: DisplayBounds;
  scaleFactor: number;
}

export interface DisplayConnectOptions {
  /** The choice for a session that hasn't got one yet. */
  resolution?: DisplayResolution;
  /** End a running (or failed) connection first instead of taking it over. */
  restart?: boolean;
}

export class DisplaySession {
  readonly info: SessionInfo;
  private readonly profile: ConnectionProfile;
  private readonly secret: string | null;
  private nativeStarted = false;
  /** Bumped on every native start, so callbacks from a stopped attempt are ignored. */
  private generation = 0;
  private statusListeners = new Set<(state: DisplaySessionState, message?: string) => void>();
  private trustListeners = new Set<(event: TrustPrompt) => void>();
  /** The trust prompt awaiting resolveTrust() — see handleCertificateVerify. Replayed to a window that takes over. */
  private pendingTrust: { prompt: TrustPrompt; nativePromptId: number } | null = null;
  private lastStatus: { state: DisplaySessionState; message?: string } | null = null;
  /** The window the native view is attached to, or null while detached. */
  private owner: BrowserWindow | null = null;
  private unbindOwner: (() => void) | null = null;
  private desktopListeners = new Set<(state: DesktopState) => void>();
  private desktop: DesktopState = { resolution: "fit", width: null, height: null, problem: null };
  private resolutionChosen = false;
  private placement: DisplayPlacement | null = null;
  /** The size last asked of the native side; reports about any other are out of date. */
  private requested: DesktopSize | null = null;
  /** The native side's last word on a size: it says nothing more if that size is asked for again. */
  private lastReport: NativeDesktopReport | null = null;
  /** What the renderer last asked for; hidden until it says otherwise (it shows its own status panel until connected). */
  private visible = false;

  constructor(sessionId: string, profile: ConnectionProfile, secret: string | null) {
    if (profile.protocol !== "rdp") {
      throw new Error(`DisplaySession created for non-display protocol: ${profile.protocol}`);
    }
    this.profile = profile;
    this.secret = secret;
    this.info = {
      sessionId,
      profileId: profile.id,
      name: profile.name,
      protocol: profile.protocol,
      host: profile.host,
      username: profile.username,
      port: profile.port || 3389,
      jumpHost: null,
      homeDir: "",
      supportsTerminal: false,
      kind: "display",
    };
  }

  onStatus(listener: (state: DisplaySessionState, message?: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(state: DisplaySessionState, message?: string): void {
    this.lastStatus = { state, message };
    if (state !== "connecting") this.pendingTrust = null;
    for (const listener of this.statusListeners) listener(state, message);
  }

  /** Fires when the resolution choice, the desktop's real size or a problem with it changes. */
  onDesktop(listener: (state: DesktopState) => void): () => void {
    this.desktopListeners.add(listener);
    return () => this.desktopListeners.delete(listener);
  }

  private emitDesktop(change: Partial<DesktopState> = {}): void {
    this.desktop = { ...this.desktop, ...change };
    for (const listener of this.desktopListeners) listener(this.desktop);
  }

  private handleDesktopReport(report: NativeDesktopReport): void {
    this.lastReport = report;
    // The size is a fact either way; the outcome only counts for the size wanted now.
    this.emitDesktop({ width: report.width, height: report.height, problem: this.knownProblem() });
  }

  /** What is known to be wrong with the size wanted now. */
  private knownProblem(): DesktopState["problem"] {
    const report = this.lastReport;
    const current =
      report !== null &&
      this.requested?.width === report.requestedWidth &&
      this.requested.height === report.requestedHeight &&
      this.requested.scalePercent === report.requestedScalePercent;
    return current && report.outcome !== "applied" ? report.outcome : null;
  }

  /** The desktop size to ask for at `placement`. A hidden pane has no size, so it keeps the last one. */
  private request(placement: DisplayPlacement, window?: BrowserWindow): DesktopSize {
    const { width, height } = placement.bounds;
    if (width > 0 && height > 0) this.placement = placement;
    else this.placement ??= { ...placement, bounds: { x: 0, y: 0, ...windowSize(window) } };
    this.requested = desktopSizeFor(this.desktop.resolution, this.placement.bounds, this.placement.scaleFactor);
    return this.requested;
  }

  /** Changes the remote desktop size, now if connected or else at the next connect. What came of it arrives through onDesktop. */
  setResolution(resolution: DisplayResolution): void {
    this.resolutionChosen = true;
    this.desktop = { ...this.desktop, resolution };
    if (!this.nativeStarted || !this.placement) {
      this.emitDesktop({ problem: null });
      return;
    }
    const desktop = this.request(this.placement);
    this.emitDesktop({ problem: this.knownProblem() });
    nativeDisplayHost.resize(this.info.sessionId, this.placement.bounds, desktop);
  }

  /** Fires when the native layer needs a trust decision for the server's TLS certificate — see handleCertificateVerify. */
  onTrustPrompt(listener: (event: TrustPrompt) => void): () => void {
    this.trustListeners.add(listener);
    return () => this.trustListeners.delete(listener);
  }

  private emitTrustPrompt(event: TrustPrompt): void {
    for (const listener of this.trustListeners) listener(event);
  }

  /**
   * Trust-on-first-use for the RDP TLS certificate, mirroring SshSession's
   * verifyHostKey — same store (known-hosts-store.ts), same "sha256
   * fingerprint" model, just keyed under the "rdp" protocol. The native
   * connect handshake is BLOCKED on its worker thread until resolveTrust()
   * answers (or the native session is stopped, which rejects), so every path
   * here must end in nativeDisplayHost.resolveCertificateTrust or a prompt.
   */
  private async handleCertificateVerify(
    fingerprint: string,
    nativePromptId: number,
    generation: number,
  ): Promise<void> {
    const { host, port } = this.profile;
    try {
      const stored = await knownHostsStore.get("rdp", host, port);
      if (generation !== this.generation || !this.nativeStarted) return; // stopped meanwhile
      if (stored === fingerprint) {
        this.answerNative(nativePromptId, true);
        return;
      }
      const changed = stored !== null;
      if (changed) {
        logger.warn("display-session", "RDP certificate fingerprint changed — possible MITM", {
          sessionId: this.info.sessionId,
          host,
          port,
        });
      }
      const promptId = `${generation}:${nativePromptId}`;
      const prompt = { promptId, fingerprint, changed, previousFingerprint: stored };
      this.pendingTrust = { prompt, nativePromptId };
      this.emitTrustPrompt(prompt);
    } catch (err) {
      logger.error("display-session", "RDP certificate verification failed", { sessionId: this.info.sessionId, err });
      if (generation !== this.generation) return;
      this.answerNative(nativePromptId, false);
    }
  }

  /**
   * Answers the trust prompt `promptId` — called from the display:trustDecision
   * IPC handler. An answer to any other prompt than the one outstanding does
   * nothing: a late answer to a stopped attempt must not accept the next
   * attempt's certificate. Throws if the trusted certificate couldn't be saved;
   * the connection is then refused rather than left waiting.
   */
  async resolveTrust(promptId: string, trusted: boolean): Promise<void> {
    const pending = this.pendingTrust;
    if (!pending || pending.prompt.promptId !== promptId) return;
    const generation = this.generation;
    this.pendingTrust = null;
    let accepted = false;
    try {
      if (trusted) {
        await knownHostsStore.trust("rdp", this.profile.host, this.profile.port, pending.prompt.fingerprint);
        accepted = true;
      }
    } finally {
      if (generation === this.generation) this.answerNative(pending.nativePromptId, accepted);
    }
  }

  private answerNative(nativePromptId: number, trusted: boolean): void {
    if (nativeDisplayHost.resolveCertificateTrust(this.info.sessionId, nativePromptId, trusted)) return;
    logger.warn("display-session", "RDP certificate answer had no prompt waiting for it", {
      sessionId: this.info.sessionId,
    });
  }

  /**
   * Starts the native view + RDP session in `window` at `placement`, or — if
   * it's already running and this isn't a restart — makes `window` the owner
   * (moving the view there) and replays the current status, desktop size and
   * any pending trust prompt to listeners. A restart goes straight to
   * "connecting", with no "closed" in between.
   * Never throws for native failures: they're reported as an "error" status
   * with a message meant for the user.
   */
  connectNative(window: BrowserWindow, placement: DisplayPlacement, options: DisplayConnectOptions = {}): void {
    if (options.resolution && !this.resolutionChosen) {
      this.resolutionChosen = true;
      this.desktop = { ...this.desktop, resolution: options.resolution };
    }
    if (this.nativeStarted && options.restart) this.destroyNative();
    if (this.nativeStarted) {
      this.attachTo(window, placement);
      this.emitDesktop();
      if (this.lastStatus) this.emitStatus(this.lastStatus.state, this.lastStatus.message);
      if (this.pendingTrust) this.emitTrustPrompt(this.pendingTrust.prompt);
      return;
    }
    if (window.isDestroyed()) return;
    const generation = ++this.generation;
    this.nativeStarted = true;
    this.pendingTrust = null;
    this.lastReport = null;
    this.emitStatus("connecting");
    this.emitDesktop({ width: null, height: null, problem: null });
    try {
      const started = nativeDisplayHost.connect({
        sessionId: this.info.sessionId,
        protocol: this.profile.protocol as "rdp",
        host: this.profile.host,
        port: this.profile.port,
        username: this.profile.username,
        secret: this.secret,
        nativeWindowHandle: window.getNativeWindowHandle(),
        bounds: placement.bounds,
        desktop: this.request(placement, window),
        onStatus: (state, message) => {
          // Not gated on nativeStarted: a refused start says why in a status that arrives after createSession returned.
          if (generation === this.generation) this.emitStatus(state, message);
        },
        onCertificateVerify: (fingerprint, promptId) =>
          void this.handleCertificateVerify(fingerprint, promptId, generation),
        onDesktop: (report) => {
          if (generation === this.generation && this.nativeStarted) this.handleDesktopReport(report);
        },
      });
      if (!started) {
        // The native side already queued an "error" status saying why.
        this.nativeStarted = false;
        return;
      }
      this.bindOwner(window);
      nativeDisplayHost.setVisible(this.info.sessionId, this.visible, false);
    } catch (err) {
      this.nativeStarted = false;
      const message = err instanceof Error ? err.message : String(err);
      logger.error("display-session", "Failed to start native display session", {
        sessionId: this.info.sessionId,
        message,
      });
      this.emitStatus("error", message);
    }
  }

  private attachTo(window: BrowserWindow, placement: DisplayPlacement): void {
    if (window === this.owner) {
      this.place(placement);
      return;
    }
    if (window.isDestroyed()) return;
    const desktop = this.request(placement, window);
    if (nativeDisplayHost.attach(this.info.sessionId, window.getNativeWindowHandle(), placement.bounds, desktop)) {
      this.bindOwner(window);
      nativeDisplayHost.setVisible(this.info.sessionId, this.visible, false);
    }
  }

  private place(placement: DisplayPlacement): void {
    const desktop = this.request(placement);
    nativeDisplayHost.resize(this.info.sessionId, placement.bounds, desktop);
  }

  private bindOwner(window: BrowserWindow): void {
    this.unbindOwner?.();
    this.owner = window;
    // "close", not "closed": by "closed" the native window may already be
    // freed. If the close is cancelled, the next resize from it re-attaches.
    const onClose = () => {
      if (this.owner !== window) return;
      this.clearOwner();
      if (this.nativeStarted) nativeDisplayHost.detach(this.info.sessionId);
    };
    window.on("close", onClose);
    this.unbindOwner = () => window.removeListener("close", onClose);
  }

  private clearOwner(): void {
    this.unbindOwner?.();
    this.unbindOwner = null;
    this.owner = null;
  }

  /** True if `window` may act on the view: it owns it, or nobody does. */
  private mayControl(window: BrowserWindow | undefined): boolean {
    return !window || !this.owner || window === this.owner;
  }

  /**
   * Repositions the view. A request from a window that doesn't own it is
   * ignored, except that a detached view is re-attached to the asking window.
   */
  resizeNative(placement: DisplayPlacement, window?: BrowserWindow): void {
    if (!this.nativeStarted) return;
    if (!this.owner && window) {
      this.attachTo(window, placement);
      return;
    }
    if (!this.mayControl(window)) return;
    this.place(placement);
  }

  /** Takes the view out of its window (the pane unmounted) but keeps the connection. */
  detachNative(window?: BrowserWindow): void {
    if (window && window !== this.owner) return;
    const owner = this.owner;
    this.clearOwner();
    if (this.nativeStarted && nativeDisplayHost.detach(this.info.sessionId)) focusPage(owner);
  }

  /**
   * Shows/hides the view — the renderer hides it under DOM overlays and while
   * its own status panel is up. `focus` gives a shown view the keyboard;
   * hiding one that has it hands the keyboard to the page.
   */
  setVisible(visible: boolean, window?: BrowserWindow, focus = false): void {
    if (!this.mayControl(window)) return;
    this.visible = visible;
    if (this.nativeStarted && nativeDisplayHost.setVisible(this.info.sessionId, visible, visible && focus)) {
      focusPage(this.owner);
    }
  }

  sendCtrlAltDel(): void {
    if (this.nativeStarted && this.lastStatus?.state === "connected") {
      nativeDisplayHost.sendCtrlAltDel(this.info.sessionId);
    }
  }

  private destroyNative(): boolean {
    const owner = this.owner;
    this.clearOwner();
    this.pendingTrust = null;
    if (!this.nativeStarted) return false;
    this.nativeStarted = false;
    this.generation++;
    this.requested = null;
    if (nativeDisplayHost.destroy(this.info.sessionId)) focusPage(owner);
    return true;
  }

  /** Ends the RDP connection but keeps this session open, so the pane can offer Reconnect (connectNative again). */
  stopNative(): void {
    this.destroyNative();
    this.emitStatus("closed");
  }

  async close(): Promise<void> {
    this.destroyNative();
    this.emitStatus("closed");
    this.statusListeners.clear();
    this.trustListeners.clear();
    this.desktopListeners.clear();
  }
}

/** Without this nothing in the window would have the keyboard once the native view gives it up. */
function focusPage(window: BrowserWindow | null): void {
  // Only in the window being used: focusing a page also brings its window forward.
  if (window && !window.isDestroyed() && window.isFocused()) window.webContents.focus();
}

/** Stand-in for the size of a pane that hasn't been shown yet. */
function windowSize(window?: BrowserWindow): { width: number; height: number } {
  if (!window) return { width: 1280, height: 720 };
  const [width, height] = window.getContentSize();
  return { width, height };
}
