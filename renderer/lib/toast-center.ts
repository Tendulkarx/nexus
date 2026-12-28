/**
 * Decides what happens to a notification over its life; lib/ui/toast.tsx draws them. Only the newest shows in the
 * corner, so a stack never spreads over other controls, and none show there while a dialog is open: they'd cover its
 * buttons. Nothing is lost by that: time stands still for a notification nobody can see, and an error or warning raised
 * while a dialog is open shows inside the dialog.
 */
import type * as React from "react";

export type ToastType = "default" | "success" | "info" | "warning" | "error";

export interface ToastOptions {
  /** Raising the same id again replaces that notification and brings it to the front. */
  id?: string | number;
  description?: React.ReactNode;
  /** How long it stays, in milliseconds. Infinity: until dismissed. */
  duration?: number;
  action?: { label: string; onClick: () => void };
}

export interface ToastItem {
  id: string | number;
  /** Different every time it's raised. */
  key: string;
  type: ToastType;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: ToastOptions["action"];
  /** Milliseconds it still has to be seen for. */
  remaining: number;
  /** Raised while a dialog was open that hasn't closed since. */
  duringModal: boolean;
}

export interface ToastSnapshot {
  /** Not dismissed yet, newest first. */
  items: readonly ToastItem[];
  /** The ones for the open dialog to show, newest first. */
  notices: readonly ToastItem[];
  modalOpen: boolean;
}

export const DEFAULT_DURATION = 5000;
/** One being pointed at or read with the keyboard is left alone, and gets this long afterwards. */
const HELD_EXTENSION = 1000;

const mustBeSeen = (item: ToastItem) => item.type === "error" || item.type === "warning";

export class ToastCenter {
  private items: ToastItem[] = [];
  private modalOpen = false;
  private snapshot: ToastSnapshot = { items: [], notices: [], modalOpen: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private countedAt = 0;
  private nextKey = 1;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly corner: { show: (item: ToastItem) => void; hide: (key: string) => void },
    private readonly isHeld: () => boolean = () => false,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ToastSnapshot => this.snapshot;

  raise(type: ToastType, title: React.ReactNode, options: ToastOptions = {}): string | number {
    this.countDown();
    const key = `toast-${this.nextKey++}`;
    const item: ToastItem = {
      id: options.id ?? key,
      key,
      type,
      title,
      description: options.description,
      action: options.action,
      remaining: options.duration ?? DEFAULT_DURATION,
      duringModal: this.modalOpen,
    };
    this.remove((other) => other.id === item.id);
    this.items = [item, ...this.items];
    this.corner.show(item);
    this.changed();
    return item.id;
  }

  /** Without an id, all of them. */
  dismiss(id?: string | number): void {
    this.countDown();
    this.remove((item) => id === undefined || item.id === id);
    this.changed();
  }

  /** The corner has drawn it, which can be after it was dismissed or replaced: hiding it had no effect then. */
  shown(key: string): void {
    if (!this.items.some((item) => item.key === key)) this.corner.hide(key);
  }

  /** The user closed it in the corner, which has already taken it away. */
  closed(key: string): void {
    this.countDown();
    this.items = this.items.filter((item) => item.key !== key);
    this.changed();
  }

  setModalOpen(open: boolean): void {
    if (open === this.modalOpen) return;
    this.countDown();
    this.modalOpen = open;
    if (!open) this.items = this.items.map((item) => (item.duringModal ? { ...item, duringModal: false } : item));
    this.changed();
  }

  private remove(which: (item: ToastItem) => boolean): void {
    for (const item of this.items) if (which(item)) this.corner.hide(item.key);
    this.items = this.items.filter((item) => !which(item));
  }

  /** Whether its time is running, which it only does while it can be seen. */
  private isRunning(item: ToastItem): boolean {
    if (item.remaining === Infinity) return false;
    // Its button is only in the corner, so it has to get there.
    if (this.modalOpen) return item === this.snapshot.notices[0] && !item.action;
    return item === this.items[0] || !mustBeSeen(item);
  }

  private countDown(): void {
    const elapsed = Date.now() - this.countedAt;
    this.countedAt = Date.now();
    for (const item of this.items) if (this.isRunning(item)) item.remaining -= elapsed;
  }

  private changed(): void {
    const notices = this.modalOpen ? this.items.filter((item) => item.duringModal && mustBeSeen(item)) : [];
    this.snapshot = { items: this.items, notices, modalOpen: this.modalOpen };
    clearTimeout(this.timer);
    const next = Math.min(...this.items.filter((item) => this.isRunning(item)).map((item) => item.remaining));
    if (next !== Infinity) this.timer = setTimeout(this.expire, Math.max(0, next));
    for (const listener of this.listeners) listener();
  }

  private expire = (): void => {
    this.countDown();
    const due = this.items.filter((item) => this.isRunning(item) && item.remaining <= 0);
    if (due.length > 0 && this.isHeld()) for (const item of due) item.remaining = HELD_EXTENSION;
    else this.remove((item) => due.includes(item));
    this.changed();
  };
}
