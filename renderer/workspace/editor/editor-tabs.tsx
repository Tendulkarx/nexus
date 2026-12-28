/**
 * The editor's tab strip: one tab per open file, with the same keys as the session and terminal tabs (arrows, Home and
 * End move and select; Delete or Backspace closes). It only reports what was asked; EditorPanel acts on it and puts
 * the focus back on a tab when the keyboard was used.
 */
import * as React from "react";
import { XIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { rovingTarget } from "@renderer/lib/tab-navigation";
import type { EditorDocument } from "./document-store";

export type TabKeyAction = { kind: "select"; id: number } | { kind: "close" };

/** What a key pressed on tab `current` does; null when the tab strip has no use for it. */
export function tabKeyAction(ids: readonly number[], current: number, key: string): TabKeyAction | null {
  if (key === "Delete" || key === "Backspace") return { kind: "close" };
  const target = rovingTarget(ids.map(String), String(current), key);
  return target === null ? null : { kind: "select", id: Number(target) };
}

/** Ids tying each tab to the one panel below it; `prefix` keeps two editors in a window apart. */
export const editorTabId = (prefix: string, docId: number) => `${prefix}-tab-${docId}`;
export const editorPanelId = (prefix: string) => `${prefix}-panel`;

interface EditorTabsProps {
  documents: readonly EditorDocument[];
  activeId: number;
  idPrefix: string;
  onSelect: (id: number, viaKeyboard: boolean) => void;
  onClose: (doc: EditorDocument, viaKeyboard: boolean) => void;
  onTabBlur: (id: number) => void;
}

export function EditorTabs({ documents, activeId, idPrefix, onSelect, onClose, onTabBlur }: EditorTabsProps) {
  function onKeyDown(e: React.KeyboardEvent, doc: EditorDocument) {
    const action = tabKeyAction(
      documents.map((d) => d.id),
      doc.id,
      e.key,
    );
    if (!action) return;
    e.preventDefault();
    if (action.kind === "close") onClose(doc, true);
    else onSelect(action.id, true);
  }

  return (
    <div role="tablist" aria-label="Open files" className="flex min-w-0 flex-1 overflow-x-auto">
      {documents.map((doc) => {
        const selected = doc.id === activeId;
        return (
          <div
            key={doc.id}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(doc, false);
            }}
            className={cn(
              "group flex h-8 max-w-[220px] shrink-0 items-center border-r border-separator text-xs",
              selected ? "bg-control text-primary" : "text-secondary hover:bg-control-subtle",
            )}
          >
            <button
              id={editorTabId(idPrefix, doc.id)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={selected ? editorPanelId(idPrefix) : undefined}
              tabIndex={selected ? 0 : -1}
              title={doc.path}
              onClick={() => onSelect(doc.id, false)}
              onKeyDown={(e) => onKeyDown(e, doc)}
              onBlur={() => onTabBlur(doc.id)}
              className="flex h-full min-w-0 items-center gap-1.5 pl-3 pr-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent"
            >
              {doc.dirty && (
                <span className="size-1.5 shrink-0 rounded-full bg-accent" role="img" aria-label="Unsaved changes" />
              )}
              <span className={cn("truncate", (doc.conflict || doc.error) && "text-support-red")}>{doc.name}</span>
            </button>
            <button
              type="button"
              tabIndex={selected ? 0 : -1}
              aria-label={`Close ${doc.name}`}
              title={`Close ${doc.name}`}
              onClick={() => onClose(doc, false)}
              className="mr-1.5 flex size-4 shrink-0 items-center justify-center rounded opacity-60 outline-none hover:bg-control hover:opacity-100 focus-visible:ring-1 focus-visible:ring-accent"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
