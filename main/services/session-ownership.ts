/**
 * Which windows (webContents) are using each session. A session is claimed
 * by the window that opened it (session:connect, session:openLocal) and by
 * any window it's popped out into (window:openSessionWindow). When a window
 * is closed, its renderer crashes, or it reloads/navigates away, it drops its
 * claims; a session no window claims any more is handed to the orphan
 * handler (session-manager disconnect: port forwards, edit watchers,
 * terminals and the connection itself), so nothing outlives the UI that
 * could show or stop it.
 *
 * No Electron import: owners are anything webContents-shaped, so this is
 * tested with plain EventEmitters.
 */
import { logger } from "../logger.js";

export interface SessionOwner {
  readonly id: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  isDestroyed(): boolean;
}

interface NavigationDetails {
  isMainFrame?: boolean;
  isSameDocument?: boolean;
}

export type OrphanHandler = (sessionIds: string[], reason: string) => void;

export class SessionOwnership {
  /** sessionId → ids of the webContents using it. */
  private owners = new Map<string, Set<number>>();
  /** webContents ids we've attached lifecycle listeners to. */
  private watched = new Set<number>();
  private onOrphaned: OrphanHandler = () => undefined;

  setOrphanHandler(handler: OrphanHandler): void {
    this.onOrphaned = handler;
  }

  /** Records that `owner` uses `sessionId`. Safe to call more than once. */
  claim(sessionId: string, owner: SessionOwner): void {
    if (owner.isDestroyed()) {
      // The window went away while the session was connecting.
      if (!this.owners.get(sessionId)?.size) this.onOrphaned([sessionId], "window closed while connecting");
      return;
    }
    let set = this.owners.get(sessionId);
    if (!set) this.owners.set(sessionId, (set = new Set()));
    set.add(owner.id);
    this.watch(owner);
  }

  /** True when `ownerId` claims `sessionId`. */
  isOwnedBy(sessionId: string, ownerId: number): boolean {
    return this.owners.get(sessionId)?.has(ownerId) ?? false;
  }

  hasOwners(sessionId: string): boolean {
    return (this.owners.get(sessionId)?.size ?? 0) > 0;
  }

  /**
   * Drops one window's claim on a session (it handed the session to a
   * popped-out window). Orphans the session if no window is left.
   */
  unclaim(sessionId: string, ownerId: number): void {
    const set = this.owners.get(sessionId);
    if (!set?.delete(ownerId) || set.size > 0) return;
    this.owners.delete(sessionId);
    this.onOrphaned([sessionId], "last window let go");
  }

  /** Forgets a session that has ended (disconnect, dropped connection). */
  forget(sessionId: string): void {
    this.owners.delete(sessionId);
  }

  /** Drops every claim `ownerId` holds and returns the sessions no window claims any more. */
  releaseOwner(ownerId: number): string[] {
    const orphaned: string[] = [];
    for (const [sessionId, set] of this.owners) {
      if (!set.delete(ownerId)) continue;
      if (set.size === 0) {
        this.owners.delete(sessionId);
        orphaned.push(sessionId);
      }
    }
    return orphaned;
  }

  private drop(ownerId: number, reason: string): void {
    const orphaned = this.releaseOwner(ownerId);
    if (orphaned.length === 0) return;
    logger.info("session-ownership", "Closing sessions no window uses any more", { reason, sessions: orphaned.length });
    this.onOrphaned(orphaned, reason);
  }

  private watch(owner: SessionOwner): void {
    if (this.watched.has(owner.id)) return;
    this.watched.add(owner.id);
    const id = owner.id;
    owner.once("destroyed", () => {
      this.watched.delete(id);
      this.drop(id, "window closed");
    });
    owner.on("render-process-gone", () => this.drop(id, "renderer crashed"));
    owner.on("did-start-navigation", (details: NavigationDetails) => {
      if (details?.isMainFrame && !details.isSameDocument) this.drop(id, "window reloaded");
    });
  }
}

export const sessionOwnership = new SessionOwnership();
