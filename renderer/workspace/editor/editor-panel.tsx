/**
 * The in-app editor for a session's small remote text files: a tab per open
 * document, one CodeMirror view showing the active one, and a banner when a
 * save failed or needs a decision. Documents live in document-store.ts, so
 * this can unmount without losing anything. It can share the screen with the
 * file panes and the terminal (workspace/panel-layout.ts).
 * Files it can't edit safely go to the external editor (edit-manager.ts).
 */
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, Loader2Icon, RotateCwIcon, SaveIcon } from "lucide-react";
import { EditorSelection, EditorState } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Button, Text, toast } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import { closeDocumentPrompt, reloadDocumentPrompt } from "@renderer/lib/close-confirmation";
import { editorDocuments, useEditingHeld, useSessionDocuments } from "@renderer/lib/editor-documents";
import { confirmDiscard } from "@renderer/lib/session-prompts";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { isTextField } from "@renderer/workspace/files/pane-registry";
import { friendlyFsError } from "@shared/error-message";
import type { EditConflict, EditUnsupportedReason } from "@shared/ipc-contract";
import type { EditorDocument } from "./document-store";
import { locateLine } from "./document-text";
import { EditorTabs, editorPanelId, editorTabId } from "./editor-tabs";
import { editorTheme, languageExtension, nexusHighlightStyle } from "./editor-theme";

const UNSUPPORTED_TEXT: Record<EditUnsupportedReason, string> = {
  binary: "This looks like a binary file, so it can't be edited here.",
  "too-large": "This file is too large for the built-in editor (256 KB or more).",
  encoding: "This file isn't UTF-8 text, so saving it from here would damage it.",
};

function conflictText(name: string, conflict: EditConflict): { text: string; overwrite: string } {
  switch (conflict.reason) {
    case "changed":
      return {
        text: `“${name}” changed on the server since you opened it. Nothing was saved.`,
        overwrite: "Overwrite",
      };
    case "missing":
      return { text: `“${name}” is no longer on the server. Nothing was saved.`, overwrite: "Save as New File" };
    case "unverified":
      return {
        text: `Couldn't check whether “${name}” changed on the server${conflict.detail ? ` (${conflict.detail})` : ""}. Nothing was saved.`,
        overwrite: "Overwrite Anyway",
      };
  }
}

function buildState(doc: EditorDocument, save: () => void): EditorState | null {
  const buffer = editorDocuments.buffer(doc.id);
  if (!buffer) return null;
  if (buffer.state) return buffer.state;
  const state = EditorState.create({
    doc: buffer.text,
    extensions: [
      buffer.lineEnding === "mixed" ? EditorState.lineSeparator.of("\n") : [],
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      rectangularSelection(),
      indentOnInput(),
      bracketMatching(),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": doc.path }),
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            save();
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
      ]),
      languageExtension(doc.name) ?? [],
      syntaxHighlighting(nexusHighlightStyle),
      editorTheme,
      EditorView.updateListener.of((update) => editorDocuments.update(doc.id, update.state)),
    ],
  });
  editorDocuments.attach(doc.id, state);
  return state;
}

/** The CodeMirror view for one loaded document. Keyed by document and revision, so each load starts fresh. */
function DocumentEditor({
  doc,
  onSave,
  takesFocus,
  focusCue,
}: {
  doc: EditorDocument;
  onSave: () => void;
  /** Changes when the user asked for the document: opened the file again, or pressed the Editor button. */
  focusCue: string;
  /** Asked before taking the focus: false while the keyboard is moving along the tabs or typing somewhere else. */
  takesFocus: () => boolean;
}) {
  const hostRef = React.useRef<HTMLDivElement>(null);
  const viewRef = React.useRef<EditorView | null>(null);
  const save = useStableCallback(onSave);
  const wantsFocus = useStableCallback(takesFocus);
  const initial = React.useRef(doc);

  // Layout effects: the scroll position has to be read before the view leaves the page.
  React.useLayoutEffect(() => {
    const { id } = initial.current;
    const state = buildState(initial.current, save);
    if (!state || !hostRef.current) return;
    const scroll = editorDocuments.buffer(id)?.scroll;
    const view = new EditorView({
      parent: hostRef.current,
      state,
      scrollTo: scroll ?? undefined,
      // A change that's turned away never reaches the view; CodeMirror puts the page back as it was.
      dispatchTransactions: (transactions, target) => {
        if (editorDocuments.accepts(transactions)) target.update(transactions);
      },
    });
    viewRef.current = view;
    if (wantsFocus()) view.focus();
    return () => {
      editorDocuments.setScroll(id, view.scrollSnapshot());
      view.destroy();
      viewRef.current = null;
    };
  }, [save, wantsFocus]);

  const { id, reveal } = doc;
  React.useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || !reveal) return;
    const { doc: text } = view.state;
    const line = text.line(locateLine(text.lines, (n) => text.line(n).text, reveal.line, reveal.snippet));
    view.dispatch({
      selection: EditorSelection.cursor(line.from),
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    if (wantsFocus()) view.focus();
    editorDocuments.clearReveal(id);
  }, [id, reveal, wantsFocus]);

  React.useLayoutEffect(() => {
    if (wantsFocus()) viewRef.current?.focus();
  }, [focusCue, wantsFocus]);

  return <div ref={hostRef} className="h-full min-w-0 overflow-hidden" />;
}

/** Files and terminals share the screen with the editor, so a file that finishes loading never takes typing from them. */
function mayTakeFocus(panel: HTMLElement | null, focused: Element | null): boolean {
  return !isTextField(focused) || (panel?.contains(focused) ?? false);
}

function Banner({ tone, children }: { tone: "red" | "yellow"; children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center gap-2 border-b border-separator px-3 py-2 text-xs shrink-0",
        tone === "red" ? "bg-support-red/10" : "bg-support-yellow/15",
      )}
    >
      {children}
    </div>
  );
}

/**
 * Stays mounted while files are open; `visible` is false while another panel has its place. Coming back because
 * there's room again doesn't move the keyboard here: only opening a file does, or a new `shownByUser` count.
 */
export function EditorPanel({
  sessionId,
  visible,
  shownByUser,
}: {
  sessionId: string;
  visible: boolean;
  shownByUser: number;
}) {
  const qc = useQueryClient();
  const root = React.useRef<HTMLDivElement>(null);
  const { documents, activeId, openRequests } = useSessionDocuments(sessionId);
  const held = useEditingHeld();
  const active = documents.find((d) => d.id === activeId) ?? null;
  const dirty = documents.filter((d) => d.dirty);
  const idPrefix = React.useId();
  /** The tab the keyboard moved to, until focus leaves it: its document mustn't take the focus when it appears. */
  const keyboardTab = React.useRef<number | null>(null);

  React.useLayoutEffect(() => {
    if (activeId === null || keyboardTab.current !== activeId) return;
    document.getElementById(editorTabId(idPrefix, activeId))?.focus();
  }, [activeId, idPrefix]);

  function select(id: number, viaKeyboard: boolean) {
    keyboardTab.current = viaKeyboard ? id : null;
    editorDocuments.activate(id);
  }

  async function save(doc: EditorDocument, overwrite = false) {
    const outcome = await editorDocuments.save(doc.id, { overwrite });
    if (outcome === "saved") {
      toast.success(`Saved “${doc.name}”`);
      void qc.invalidateQueries({ queryKey: ["preview", "remote", doc.sessionId, doc.path] });
      void qc.invalidateQueries({ queryKey: ["remote", doc.sessionId] });
    }
    return outcome;
  }

  /** One at a time, stopping on nothing: each document keeps its own banner if it couldn't be saved. */
  async function saveAll() {
    let unsaved = 0;
    for (const doc of dirty) {
      const outcome = await save(doc);
      if (outcome === "conflict" || outcome === "failed") unsaved++;
    }
    if (unsaved > 0) toast.error(unsaved === 1 ? "1 file wasn't saved" : `${unsaved} files weren't saved`);
  }

  async function close(doc: EditorDocument, viaKeyboard = false) {
    if (doc.dirty && !(await confirmDiscard(closeDocumentPrompt(doc.name)))) return;
    editorDocuments.close(doc.id);
    // Rendering waits until this returns, so the next tab is marked before its document appears.
    keyboardTab.current = viaKeyboard ? editorDocuments.forSession(doc.sessionId).activeId : null;
  }

  async function reload(doc: EditorDocument) {
    if (doc.dirty && !(await confirmDiscard(reloadDocumentPrompt(doc.name)))) return;
    await editorDocuments.reload(doc.id);
  }

  async function openExternally(doc: EditorDocument) {
    try {
      await ipc.edit.open({ sessionId, path: doc.path });
      toast.success(`Opened “${doc.name}” from the server`, {
        description: doc.dirty ? "Your unsaved changes are still in this tab." : "Changes save back to the server.",
      });
    } catch (err) {
      toast.error(`Couldn't open “${doc.name}”`, { description: friendlyFsError(err).title });
    }
  }

  if (!active) return null;
  const conflict = active.conflict && conflictText(active.name, active.conflict);

  return (
    <div ref={root} className="@container flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-separator bg-chrome pr-2 shrink-0">
        <EditorTabs
          documents={documents}
          activeId={active.id}
          idPrefix={idPrefix}
          onSelect={select}
          onClose={(doc, viaKeyboard) => void close(doc, viaKeyboard)}
          onTabBlur={(id) => {
            if (keyboardTab.current === id) keyboardTab.current = null;
          }}
        />
        <Button
          variant="transparent"
          size="small"
          iconOnly
          aria-label="Reload from server"
          title="Reload from server"
          disabled={active.phase.kind !== "ready" || active.busy !== null}
          onClick={() => void reload(active)}
        >
          <RotateCwIcon className={cn("size-3.5", active.busy === "reloading" && "animate-spin")} />
        </Button>
        <Button
          variant="transparent"
          size="small"
          aria-label="Edit in External App"
          title="Edit in External App"
          onClick={() => void openExternally(active)}
        >
          <ExternalLinkIcon className="size-3.5" />
          <span className="hidden @xl:inline">Edit in External App</span>
        </Button>
        {dirty.length > 1 && (
          <Button variant="filled" size="small" onClick={() => void saveAll()}>
            Save All ({dirty.length})
          </Button>
        )}
        <Button
          variant="accent"
          size="small"
          title="Save (⌘S)"
          disabled={!active.dirty || active.busy !== null}
          onClick={() => void save(active)}
        >
          <SaveIcon className="size-3.5" />
          {active.busy === "saving" ? "Saving…" : "Save"}
        </Button>
      </div>

      {held && (
        <Banner tone="yellow">
          <span className="min-w-0 flex-1 text-primary">Editing is paused while Nexus quits.</span>
        </Banner>
      )}
      {conflict && (
        <Banner tone="yellow">
          <span className="min-w-0 flex-1 select-text text-primary">{conflict.text}</span>
          <Button variant="transparent" size="small" onClick={() => editorDocuments.dismissConflict(active.id)}>
            Not Now
          </Button>
          {active.conflict?.reason === "changed" && (
            <Button variant="filled" size="small" disabled={active.busy !== null} onClick={() => void reload(active)}>
              Reload from Server
            </Button>
          )}
          <Button
            variant="destructive"
            size="small"
            disabled={active.busy !== null}
            onClick={() => void save(active, true)}
          >
            {conflict.overwrite}
          </Button>
        </Banner>
      )}
      {active.error && (
        <Banner tone="red">
          <span className="min-w-0 flex-1 select-text text-primary">
            {friendlyFsError(active.error).title.replace(/[^.!?]$/, "$&.")}
            {active.dirty && " Your changes are still here."}
          </span>
        </Banner>
      )}

      <div
        role="tabpanel"
        id={editorPanelId(idPrefix)}
        aria-labelledby={editorTabId(idPrefix, active.id)}
        className="min-h-0 flex-1"
      >
        {active.phase.kind === "ready" ? (
          <DocumentEditor
            key={`${active.id}:${active.revision}`}
            doc={active}
            onSave={() => void save(active)}
            focusCue={`${shownByUser}:${openRequests}`}
            takesFocus={() =>
              visible && keyboardTab.current !== active.id && mayTakeFocus(root.current, document.activeElement)
            }
          />
        ) : active.phase.kind === "loading" ? (
          <div className="flex h-full items-center justify-center" aria-busy="true">
            <Loader2Icon className="size-5 animate-spin text-tertiary" aria-label="Loading" />
          </div>
        ) : active.phase.kind === "failed" ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <Text color="secondary" variant="small" className="select-text">
              {friendlyFsError(active.phase.message).title}
            </Text>
            <Button variant="filled" size="small" onClick={() => void editorDocuments.load(active.id)}>
              Try Again
            </Button>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <Text color="secondary">{UNSUPPORTED_TEXT[active.phase.reason]}</Text>
            <Text color="tertiary" variant="small">
              Use Edit in External App instead.
            </Text>
          </div>
        )}
      </div>
    </div>
  );
}
