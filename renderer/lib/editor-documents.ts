/**
 * The window's in-app editor documents (workspace/editor/document-store.ts)
 * and what keeps unsaved ones from being lost: main is told how many there
 * are, for the quit warning, and can hold editing while it quits; closing or reloading the window is held until
 * the user agrees (main/index.ts answers beforeunload with a dialog).
 */
import * as React from "react";
import { DocumentStore, type Reveal, type SessionDocuments } from "@renderer/workspace/editor/document-store";
import { ipc } from "./ipc";

export const editorDocuments = new DocumentStore({
  quickOpen: (req) => ipc.edit.quickOpen(req),
  quickSave: (req) => ipc.edit.quickSave(req),
});

/** Opens a remote file in its session's editor, at a line when it comes from a search. */
export function openInEditor(sessionId: string, path: string, reveal?: Reveal): void {
  void editorDocuments.open(sessionId, path, reveal ?? null);
}

export function useSessionDocuments(sessionId: string): SessionDocuments {
  return React.useSyncExternalStore(editorDocuments.subscribe, () => editorDocuments.forSession(sessionId));
}

export function useEditingHeld(): boolean {
  return React.useSyncExternalStore(editorDocuments.subscribe, () => editorDocuments.held);
}

if (typeof window !== "undefined") {
  let reported = 0;
  // Listening comes before the first report, which is what makes main send holds here.
  ipc.edit.onHold(({ id, held }) => {
    editorDocuments.setHeld(held);
    if (!held) return;
    void ipc.edit.held({ id, count: editorDocuments.dirtyCount() }).catch(() => {
      // Main then treats this window as not held, and beforeunload asks.
    });
  });
  void ipc.edit.unsavedCount({ count: 0 }).catch(() => undefined);
  editorDocuments.subscribe(() => {
    const count = editorDocuments.dirtyCount();
    if (count === reported) return;
    reported = count;
    void ipc.edit.unsavedCount({ count }).catch(() => {
      // beforeunload below still guards the window.
    });
  });
  window.addEventListener("beforeunload", (event) => {
    if (editorDocuments.dirtyCount() > 0) event.preventDefault();
  });
}
