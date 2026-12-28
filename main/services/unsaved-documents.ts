/**
 * How many in-app editor documents with unsaved changes each window holds, and
 * what the user agreed to lose of them by quitting.
 *
 * The buffers live only in the renderer, which reports the count. To quit,
 * hold() first stops every window's editor from taking changes and gets the
 * final counts, so nothing can be typed between the question and the exit that
 * the answer didn't cover. A window that doesn't confirm the hold in time isn't
 * covered: its own beforeunload guard then asks (will-prevent-unload in
 * main/index.ts).
 */
import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { EditHoldEvent } from "@shared/ipc-contract";

interface EditorWindow {
  readonly id: number;
  once(event: string, listener: () => void): unknown;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface DocumentsReview {
  documents: number;
  /** `increases` as it was: a document that became unsaved since isn't covered. */
  increases: number;
}

const HOLD_TIMEOUT_MS = 1_000;

export class UnsavedDocuments {
  private windows = new Map<number, { window: EditorWindow; count: number }>();
  private raised = 0;
  /** The current hold: its id, and the windows that have confirmed it. */
  private holding: { id: number; confirmed: Set<number>; changed: () => void } | null = null;
  private lastHoldId = 0;
  private agreed: { increases: number; windows: ReadonlySet<number> } | null = null;

  /** Goes up whenever a window reports more unsaved documents than before, so an answer given earlier can be told apart. */
  get increases(): number {
    return this.raised;
  }

  set(window: EditorWindow, count: number): void {
    if (window.isDestroyed()) return;
    const known = this.windows.get(window.id);
    const next = Math.max(0, Math.floor(count));
    if (next > (known?.count ?? 0)) this.raised++;
    this.windows.set(window.id, { window, count: next });
    if (known) return;
    const forget = () => {
      this.windows.delete(window.id);
      this.holding?.confirmed.delete(window.id);
      this.holding?.changed();
    };
    window.once("destroyed", forget);
    window.once("render-process-gone", forget);
    // Opened while quitting.
    if (this.holding) this.send(window, { id: this.holding.id, held: true });
  }

  total(): number {
    let total = 0;
    for (const { count } of this.windows.values()) total += count;
    return total;
  }

  /** Stops every window's editor from taking changes, and resolves with what's unsaved once they have (or time is up). */
  async hold(timeoutMs = HOLD_TIMEOUT_MS): Promise<DocumentsReview> {
    this.agreed = null;
    const id = ++this.lastHoldId;
    const confirmed = new Set<number>();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const changed = () => {
        if ([...this.windows.keys()].some((window) => !confirmed.has(window))) return;
        clearTimeout(timer);
        resolve();
      };
      this.holding = { id, confirmed, changed };
      for (const { window } of this.windows.values()) this.send(window, { id, held: true });
      changed();
    });
    return { documents: this.total(), increases: this.raised };
  }

  /** A window's answer to hold(): its editor takes no more changes, and has this many unsaved documents. */
  acknowledge(window: EditorWindow, id: number, count: number): void {
    this.set(window, count);
    if (this.holding?.id !== id || !this.windows.has(window.id)) return;
    this.holding.confirmed.add(window.id);
    this.holding.changed();
  }

  /** Whether nothing became unsaved since `review`. */
  unchangedSince(review: DocumentsReview): boolean {
    return this.raised === review.increases;
  }

  /** The user agreed to lose `review`. Covers only windows whose editor is held by now. */
  agree(review: DocumentsReview): void {
    this.agreed = { increases: review.increases, windows: new Set(this.holding?.confirmed) };
  }

  /** Whether this window may drop its unsaved documents without asking. */
  mayDiscard(window: { readonly id: number }): boolean {
    return this.agreed !== null && this.agreed.increases === this.raised && this.agreed.windows.has(window.id);
  }

  /** The quit was called off: editors take changes again, and closing a window asks again. */
  release(): void {
    this.agreed = null;
    if (!this.holding) return;
    const { id } = this.holding;
    this.holding = null;
    for (const { window } of this.windows.values()) this.send(window, { id, held: false });
  }

  private send(window: EditorWindow, event: EditHoldEvent): void {
    if (!window.isDestroyed()) window.send(IPC.edit.hold, event);
  }
}

export const unsavedDocuments = new UnsavedDocuments();
