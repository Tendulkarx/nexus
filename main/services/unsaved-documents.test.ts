import { EventEmitter } from "events";

import { describe, expect, it, vi } from "vitest";

import { confirmLoss } from "../quit-flow.js";
import { UnsavedDocuments } from "./unsaved-documents.js";

import type { EditHoldEvent } from "@shared/ipc-contract";

const owner = (id: number) => Object.assign(new EventEmitter(), { id, isDestroyed: () => false, send: vi.fn() });

describe("UnsavedDocuments", () => {
  it("adds up every window's latest count and forgets windows that are gone", () => {
    const unsaved = new UnsavedDocuments();
    const [a, b] = [owner(1), owner(2)];
    unsaved.set(a, 1);
    unsaved.set(a, 3);
    unsaved.set(b, 2);
    expect(unsaved.total()).toBe(5);
    a.emit("destroyed");
    expect(unsaved.total()).toBe(2);
  });

  it("counts increases, even when the total comes out the same", () => {
    const unsaved = new UnsavedDocuments();
    const a = owner(1);
    unsaved.set(a, 1);
    const before = unsaved.increases;
    unsaved.set(a, 0);
    expect(unsaved.increases).toBe(before);
    unsaved.set(a, 1);
    expect(unsaved.increases).not.toBe(before);
  });
});

/** A window with an editor: `type` changes a document unless editing is held, as DocumentStore.accepts() decides. */
function editorWindow(id: number, unsaved: UnsavedDocuments, { answers = true } = {}) {
  let held = false;
  const dirty = new Set<string>();
  const window = Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => false,
    send: (_channel: string, event: unknown) => {
      if (!answers) return;
      const hold = event as EditHoldEvent;
      held = hold.held;
      if (held) queueMicrotask(() => unsaved.acknowledge(window, hold.id, dirty.size));
    },
  });
  unsaved.set(window, 0);
  const type = (doc: string): boolean => {
    if (held) return false;
    dirty.add(doc);
    unsaved.set(window, dirty.size);
    return true;
  };
  return { window, type };
}

/** Quits as main/index.ts does, as far as documents go. */
const quit = (unsaved: UnsavedDocuments, ask: (documents: number) => Promise<boolean>) =>
  confirmLoss({
    look: () => unsaved.hold(20),
    ask: (seen) => ask(seen.documents),
    commit: (seen) => {
      if (!unsaved.unchangedSince(seen)) return false;
      unsaved.agree(seen);
      return true;
    },
  });

describe("quitting", () => {
  it("takes no edits from the question on, in documents that were unsaved already or not", async () => {
    const unsaved = new UnsavedDocuments();
    const { window, type } = editorWindow(1, unsaved);
    type("a");
    const typed: boolean[] = [];
    const confirmed = await quit(unsaved, async (documents) => {
      expect(documents).toBe(1);
      typed.push(type("a"), type("b"));
      return true;
    });
    typed.push(type("a"), type("b")); // after the answer, while connections close
    expect(confirmed).toBe(true);
    expect(typed).toEqual([false, false, false, false]);
    expect(unsaved.mayDiscard(window)).toBe(true);
  });

  it("counts an edit whose report hadn't arrived when the quit started", async () => {
    const unsaved = new UnsavedDocuments();
    const { window } = editorWindow(1, unsaved);
    window.send = (_channel, event) => unsaved.acknowledge(window, (event as EditHoldEvent).id, 2);
    expect(await unsaved.hold(20)).toMatchObject({ documents: 2 });
  });

  it("takes edits again, and asks again, once the quit is called off", async () => {
    const unsaved = new UnsavedDocuments();
    const { window, type } = editorWindow(1, unsaved);
    type("a");
    await quit(unsaved, async () => true);
    unsaved.release();
    expect(type("a")).toBe(true);
    expect(unsaved.mayDiscard(window)).toBe(false);
  });

  it("doesn't cover a window that never confirmed: it may still be typed in, so it asks when it closes", async () => {
    const unsaved = new UnsavedDocuments();
    const { window, type } = editorWindow(1, unsaved, { answers: false });
    type("a");
    expect(await quit(unsaved, async () => true)).toBe(true);
    expect(type("a")).toBe(true);
    expect(unsaved.mayDiscard(window)).toBe(false);
  });

  it("holds a window opened while quitting, without covering it", async () => {
    const unsaved = new UnsavedDocuments();
    await quit(unsaved, async () => true);
    const { window, type } = editorWindow(2, unsaved);
    expect(type("a")).toBe(false);
    expect(unsaved.mayDiscard(window)).toBe(false);
  });

  it("doesn't wait for a window that goes away", async () => {
    const unsaved = new UnsavedDocuments();
    const { window } = editorWindow(1, unsaved, { answers: false });
    const held = unsaved.hold(60_000);
    window.emit("destroyed");
    expect(await held).toMatchObject({ documents: 0 });
  });
});
