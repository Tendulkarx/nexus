/**
 * The open documents of the in-app editor, for every session in this window.
 *
 * Buffers live here, not in a component or on a session, so nothing that
 * happens to either can drop them: hiding the editor, a failed save, a lost
 * connection. A reconnect to the same server moves them to the new session id. They're
 * only ever removed by close() and discardSession(), whose callers ask first
 * when a document is dirty. Contents are kept in memory only.
 *
 * CodeMirror types only, no DOM and no window.nexusAPI, so this is tested in
 * node; lib/editor-documents.ts holds the app's instance.
 */
import type { EditorState, StateEffect, Text } from "@codemirror/state";
import type {
  EditConflict,
  EditQuickOpenRequest,
  EditQuickOpenResult,
  EditQuickSaveRequest,
  EditQuickSaveResult,
  EditUnsupportedReason,
} from "@shared/ipc-contract";
import { errorMessage } from "@shared/error-message";
import { baseName, detectLineEnding, normalizeRemotePath, type LineEnding } from "./document-text";

export interface EditorApi {
  quickOpen(req: EditQuickOpenRequest): Promise<EditQuickOpenResult>;
  quickSave(req: EditQuickSaveRequest): Promise<EditQuickSaveResult>;
}

export type DocumentPhase =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "unsupported"; reason: EditUnsupportedReason }
  | { kind: "ready" };

export interface Reveal {
  line: number;
  /** The matching line's text, to find it again if lines have moved. */
  snippet?: string;
}

/** What the UI shows. Replaced, never mutated, so it works as a React snapshot. */
export interface EditorDocument {
  readonly id: number;
  readonly sessionId: string;
  readonly path: string;
  readonly name: string;
  readonly phase: DocumentPhase;
  readonly dirty: boolean;
  readonly busy: "saving" | "reloading" | null;
  /** The last save or reload failed; the buffer is untouched. */
  readonly error: string | null;
  /** The last save needs a decision; nothing was uploaded. */
  readonly conflict: EditConflict | null;
  /** A line waiting to be scrolled to. */
  readonly reveal: Reveal | null;
  /** Counts loads from the server: a new value means the editor must rebuild from `text`. */
  readonly revision: number;
}

export interface SessionDocuments {
  readonly documents: readonly EditorDocument[];
  readonly activeId: number | null;
  /** Goes up each time a document is opened, so the workspace can bring the editor forward. */
  readonly openRequests: number;
}

/** The parts that change on every keystroke, kept out of the snapshots. */
interface Buffer {
  version: string;
  text: string;
  lineEnding: LineEnding;
  /** Set once the editor has built its state from `text`. */
  state: EditorState | null;
  savedDoc: Text | null;
  scroll: StateEffect<unknown> | null;
}

export type SaveOutcome = "saved" | "conflict" | "failed" | "skipped";

const EMPTY: SessionDocuments = { documents: [], activeId: null, openRequests: 0 };

export class DocumentStore {
  private sessions = new Map<string, SessionDocuments>();
  private buffers = new Map<number, Buffer>();
  private listeners = new Set<() => void>();
  private nextId = 1;
  private editingHeld = false;

  constructor(private readonly api: EditorApi) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // ── Reading ───────────────────────────────────────────────────────────────

  forSession(sessionId: string): SessionDocuments {
    return this.sessions.get(sessionId) ?? EMPTY;
  }

  get(id: number): EditorDocument | undefined {
    for (const { documents } of this.sessions.values()) {
      const found = documents.find((d) => d.id === id);
      if (found) return found;
    }
    return undefined;
  }

  buffer(id: number): Readonly<Buffer> | undefined {
    return this.buffers.get(id);
  }

  dirtyIn(sessionIds: Iterable<string>): EditorDocument[] {
    return [...sessionIds].flatMap((id) => this.forSession(id).documents.filter((d) => d.dirty));
  }

  dirtyCount(): number {
    return this.dirtyIn(this.sessions.keys()).length;
  }

  // ── Opening and closing ───────────────────────────────────────────────────

  /** Opens a file, or brings its document forward if it's open, with its buffer as it was. */
  async open(sessionId: string, rawPath: string, reveal: Reveal | null = null): Promise<void> {
    const path = normalizeRemotePath(rawPath);
    const current = this.forSession(sessionId);
    const openRequests = current.openRequests + 1;
    const existing = current.documents.find((d) => d.path === path);
    if (existing) {
      this.sessions.set(sessionId, { ...current, activeId: existing.id, openRequests });
      this.patch(existing.id, { reveal: reveal ?? existing.reveal });
      if (existing.phase.kind === "failed") await this.load(existing.id);
      return;
    }
    const id = this.nextId++;
    const doc: EditorDocument = {
      id,
      sessionId,
      path,
      name: baseName(path),
      phase: { kind: "loading" },
      dirty: false,
      busy: null,
      error: null,
      conflict: null,
      reveal,
      revision: 0,
    };
    this.sessions.set(sessionId, { documents: [...current.documents, doc], activeId: id, openRequests });
    this.emit();
    await this.load(id);
  }

  /** Fetches a document that has no buffer yet (first open, or trying a failed one again). */
  async load(id: number): Promise<void> {
    const doc = this.get(id);
    if (!doc || this.buffers.has(id)) return;
    this.patch(id, { phase: { kind: "loading" } });
    try {
      const result = await this.api.quickOpen({ sessionId: doc.sessionId, path: doc.path });
      if (this.get(id) && !this.buffers.has(id)) this.accept(id, result);
    } catch (err) {
      if (!this.buffers.has(id)) this.patch(id, { phase: { kind: "failed", message: errorMessage(err) } });
    }
  }

  private accept(id: number, result: EditQuickOpenResult): void {
    if (result.status === "unsupported") {
      this.patch(id, { phase: { kind: "unsupported", reason: result.reason } });
      return;
    }
    const { text, version } = result;
    this.buffers.set(id, { version, text, lineEnding: detectLineEnding(text), state: null, savedDoc: null, scroll: null });
    this.patch(id, {
      phase: { kind: "ready" },
      dirty: false,
      busy: null,
      error: null,
      conflict: null,
      revision: (this.get(id)?.revision ?? 0) + 1,
    });
  }

  activate(id: number): void {
    const doc = this.get(id);
    if (!doc) return;
    this.sessions.set(doc.sessionId, { ...this.forSession(doc.sessionId), activeId: id });
    this.emit();
  }

  /** Drops a document and its buffer. Ask first if it's dirty. */
  close(id: number): void {
    const doc = this.get(id);
    if (!doc) return;
    const current = this.forSession(doc.sessionId);
    const index = current.documents.findIndex((d) => d.id === id);
    const documents = current.documents.filter((d) => d.id !== id);
    const activeId =
      current.activeId === id ? ((documents[index] ?? documents[index - 1])?.id ?? null) : current.activeId;
    this.buffers.delete(id);
    this.sessions.set(doc.sessionId, { ...current, documents, activeId });
    this.emit();
  }

  /** Drops everything a closing session had open. Ask first if any of it is dirty. */
  discardSession(sessionId: string): void {
    const current = this.sessions.get(sessionId);
    if (!current) return;
    for (const doc of current.documents) this.buffers.delete(doc.id);
    this.sessions.delete(sessionId);
    this.emit();
  }

  /**
   * Reconnect in place: the documents carry on against the new session, checked against the same versions. Only for a
   * session to the same server and account (documentsOnReconnect in lib/reconnect-policy.ts decides).
   */
  moveSession(oldId: string, newId: string): void {
    const current = this.sessions.get(oldId);
    if (!current || oldId === newId) return;
    this.sessions.delete(oldId);
    this.sessions.set(newId, { ...current, documents: current.documents.map((d) => ({ ...d, sessionId: newId, error: null })) });
    this.emit();
  }

  // ── Editing ───────────────────────────────────────────────────────────────

  /** Nexus is quitting, or asking about it: changes made now would be lost without anyone having agreed to it. */
  get held(): boolean {
    return this.editingHeld;
  }

  setHeld(held: boolean): void {
    if (this.editingHeld === held) return;
    this.editingHeld = held;
    this.emit();
  }

  /**
   * Asked before an editor applies transactions. Every change goes through here: a read-only or filter extension
   * would have to be added to each document's state, and undo skips filters.
   */
  accepts(transactions: readonly { readonly docChanged: boolean }[]): boolean {
    return !this.editingHeld || !transactions.some((tr) => tr.docChanged);
  }

  /** The editor built its state from the loaded text: that's what "unchanged" means from here. */
  attach(id: number, state: EditorState): void {
    const buffer = this.buffers.get(id);
    if (!buffer) return;
    buffer.state = state;
    buffer.savedDoc = state.doc;
  }

  /** Every editor transaction. Dirty means different from the saved text, so undoing back to it is clean again. */
  update(id: number, state: EditorState): void {
    const buffer = this.buffers.get(id);
    if (!buffer?.savedDoc) return;
    const changed = buffer.state?.doc !== state.doc;
    buffer.state = state;
    if (changed) this.refreshDirty(id);
  }

  setScroll(id: number, scroll: StateEffect<unknown> | null): void {
    const buffer = this.buffers.get(id);
    if (buffer) buffer.scroll = scroll;
  }

  clearReveal(id: number): void {
    if (this.get(id)?.reveal) this.patch(id, { reveal: null });
  }

  private refreshDirty(id: number): void {
    const buffer = this.buffers.get(id);
    if (!buffer?.state || !buffer.savedDoc) return;
    const dirty = !buffer.state.doc.eq(buffer.savedDoc);
    if (this.get(id)?.dirty !== dirty) this.patch(id, { dirty });
  }

  // ── Saving ────────────────────────────────────────────────────────────────

  /**
   * Uploads the buffer if the server still has the version it came from. `overwrite` is the user's
   * answer to the conflict on show, and covers only the version that conflict reported.
   */
  async save(id: number, { overwrite = false } = {}): Promise<SaveOutcome> {
    const doc = this.get(id);
    const buffer = this.buffers.get(id);
    if (!doc || !buffer?.state || doc.busy) return "skipped";
    const conflict = overwrite ? doc.conflict : null;
    if (!doc.dirty && !conflict) return "skipped";

    const sent = buffer.state.doc;
    const content = sent.sliceString(0, undefined, buffer.lineEnding === "\r\n" ? "\r\n" : "\n");
    this.patch(id, { busy: "saving", error: null });
    try {
      const result = await this.api.quickSave({
        sessionId: doc.sessionId,
        path: doc.path,
        content,
        expectedVersion: conflict?.currentVersion ?? buffer.version,
        overwriteUnverified: conflict !== null && conflict.currentVersion === null,
      });
      if (result.status === "conflict") {
        this.patch(id, { busy: null, conflict: result.conflict });
        return "conflict";
      }
      buffer.version = result.version;
      buffer.savedDoc = sent;
      this.patch(id, { busy: null, conflict: null });
      this.refreshDirty(id); // still dirty if typing went on during the save
      return "saved";
    } catch (err) {
      this.patch(id, { busy: null, error: errorMessage(err) });
      return "failed";
    }
  }

  /**
   * Replaces the buffer with the server's copy. Ask first if it's dirty. The buffer stays when the
   * read fails or finds something the editor can't show, and when it was edited meanwhile.
   */
  async reload(id: number): Promise<boolean> {
    const doc = this.get(id);
    const buffer = this.buffers.get(id);
    if (!doc || !buffer || doc.busy) return false;
    const before = buffer.state?.doc;
    this.patch(id, { busy: "reloading", error: null });
    try {
      const result = await this.api.quickOpen({ sessionId: doc.sessionId, path: doc.path });
      if (!this.get(id)) return false;
      if (buffer.state?.doc !== before) throw new Error("You kept editing, so the server's copy wasn't loaded.");
      if (result.status === "unsupported") throw new Error("The server's copy can't be opened in this editor any more.");
      this.accept(id, result);
      return true;
    } catch (err) {
      this.patch(id, { busy: null, error: errorMessage(err) });
      return false;
    }
  }

  /** Puts a conflict aside without deciding: the document stays dirty and the next save checks again. */
  dismissConflict(id: number): void {
    this.patch(id, { conflict: null });
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private patch(id: number, change: Partial<EditorDocument>): void {
    const doc = this.get(id);
    if (!doc) return;
    const current = this.forSession(doc.sessionId);
    const documents = current.documents.map((d) => (d.id === id ? { ...d, ...change } : d));
    this.sessions.set(doc.sessionId, { ...current, documents });
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
