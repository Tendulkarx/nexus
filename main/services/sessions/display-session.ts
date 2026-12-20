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
import { nativeDisplayHost } from "../native-display-host.js";

import type { ConnectionProfile } from "@shared/ipc-contract";
import type { DisplayBounds, DisplaySessionState, DisplayTrustPromptEvent, SessionInfo } from "@shared/ipc-contract";

type TrustPrompt = Omit<DisplayTrustPromptEvent, "sessionId">;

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
  private pendingTrust: TrustPrompt | null = null;
  private lastStatus: { state: DisplaySessionState; message?: string } | null = null;
  /** The window the native view is attached to, or null while detached. */
  private owner: BrowserWindow | null = null;
  private unbindOwner: (() => void) | null = null;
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
  private async handleCertificateVerify(fingerprint: string, generation: number): Promise<void> {
    const { host, port } = this.profile;
    try {
      const stored = await knownHostsStore.get("rdp", host, port);
      if (generation !== this.generation || !this.nativeStarted) return; // stopped meanwhile
      if (stored === fingerprint) {
        nativeDisplayHost.resolveCertificateTrust(this.info.sessionId, true);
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
      this.pendingTrust = { fingerprint, changed, previousFingerprint: stored };
      this.emitTrustPrompt(this.pendingTrust);
    } catch (err) {
      logger.error("display-session", "RDP certificate verification failed", { sessionId: this.info.sessionId, err });
      nativeDisplayHost.resolveCertificateTrust(this.info.sessionId, false);
    }
  }

  /** Answers the trust prompt raised by handleCertificateVerify — called from the display:trustDecision IPC handler. */
  async resolveTrust(trusted: boolean): Promise<void> {
    const prompt = this.pendingTrust;
    this.pendingTrust = null;
    if (trusted && prompt) {
      await knownHostsStore.trust("rdp", this.profile.host, this.profile.port, prompt.fingerprint);
    }
    nativeDisplayHost.resolveCertificateTrust(this.info.sessionId, trusted);
  }

  /**
   * Starts the native view + RDP session in `window` at `bounds`, or — if it's
   * already running — makes `window` the owner (moving the view there) and
   * replays the current status and any pending trust prompt to listeners.
   * Never throws for native failures: they're reported as an "error" status
   * with a message meant for the user.
   */
  connectNative(window: BrowserWindow, bounds: DisplayBounds): void {
    if (this.nativeStarted) {
      this.attachTo(window, bounds);
      if (this.lastStatus) this.emitStatus(this.lastStatus.state, this.lastStatus.message);
      if (this.pendingTrust) this.emitTrustPrompt(this.pendingTrust);
      return;
    }
    if (window.isDestroyed()) return;
    const generation = ++this.generation;
    this.nativeStarted = true;
    this.pendingTrust = null;
    this.emitStatus("connecting");
    try {
      const started = nativeDisplayHost.connect({
        sessionId: this.info.sessionId,
        protocol: this.profile.protocol as "rdp",
        host: this.profile.host,
        port: this.profile.port,
        username: this.profile.username,
        secret: this.secret,
        nativeWindowHandle: window.getNativeWindowHandle(),
        bounds,
        onStatus: (state, message) => {
          if (generation === this.generation && this.nativeStarted) this.emitStatus(state, message);
        },
        onCertificateVerify: (fingerprint) => void this.handleCertificateVerify(fingerprint, generation),
      });
      if (!started) {
        // The native side already queued an "error" status saying why.
        this.nativeStarted = false;
        return;
      }
      this.bindOwner(window);
      nativeDisplayHost.setVisible(this.info.sessionId, this.visible);
    } catch (err) {
      this.nativeStarted = false;
      const message = err instanceof Error ? err.message : String(err);
      logger.error("display-session", "Failed to start native display session", { sessionId: this.info.sessionId, message });
      this.emitStatus("error", message);
    }
  }

  private attachTo(window: BrowserWindow, bounds: DisplayBounds): void {
    if (window === this.owner) {
      nativeDisplayHost.resize(this.info.sessionId, bounds);
      return;
    }
    if (window.isDestroyed()) return;
    if (nativeDisplayHost.attach(this.info.sessionId, window.getNativeWindowHandle(), bounds)) {
      this.bindOwner(window);
      nativeDisplayHost.setVisible(this.info.sessionId, this.visible);
    }
  }

  private bindOwner(window: BrowserWindow): void {
    this.unbindOwner?.();
    this.owner = window;
    // "close", not "closed": by "closed" the native window may already be
    // freed. If the close is cancelled, the next resize from it re-attaches.
    const onClose = () => {
      if (this.owner === window) this.detachNative();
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
  resizeNative(bounds: DisplayBounds, window?: BrowserWindow): void {
    if (!this.nativeStarted) return;
    if (!this.owner && window) {
      this.attachTo(window, bounds);
      return;
    }
    if (!this.mayControl(window)) return;
    nativeDisplayHost.resize(this.info.sessionId, bounds);
  }

  /** Takes the view out of its window (the pane unmounted) but keeps the connection. */
  detachNative(window?: BrowserWindow): void {
    if (window && window !== this.owner) return;
    this.clearOwner();
    if (this.nativeStarted) nativeDisplayHost.detach(this.info.sessionId);
  }

  /** Shows/hides the view — the renderer hides it under DOM overlays and while its own status panel is up. */
  setVisible(visible: boolean, window?: BrowserWindow): void {
    if (!this.mayControl(window)) return;
    this.visible = visible;
    if (this.nativeStarted) nativeDisplayHost.setVisible(this.info.sessionId, visible);
  }

  sendCtrlAltDel(): void {
    if (this.nativeStarted && this.lastStatus?.state === "connected") {
      nativeDisplayHost.sendCtrlAltDel(this.info.sessionId);
    }
  }

  private destroyNative(): boolean {
    this.clearOwner();
    this.pendingTrust = null;
    if (!this.nativeStarted) return false;
    this.nativeStarted = false;
    this.generation++;
    nativeDisplayHost.destroy(this.info.sessionId);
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
  }
}
