/**
 * One row of a file pane's virtualised list, and the column header above it.
 * Rows are memoised: every prop is a primitive, the entry (stable while its
 * listing is cached) or a handler FilePane keeps stable, so a click or arrow
 * key re-renders only the rows whose selection or focus changed. Handlers take
 * the row's index; FilePane maps it back to the entry.
 *
 * Columns: Name, Kind, Size, Date Modified. Kind and Date drop out in narrow
 * panes (the Files sidebar) via the @container on FilePane's root; the header
 * uses the same classes, so they line up.
 */
import * as React from "react";
import { FolderIcon, FileIcon, LinkIcon, ChevronUpIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import type { FsEntry } from "@shared/ipc-contract";
import { formatBytes, formatFullDate, formatModified, kindOf } from "./file-format";
import type { SortKey, SortOrder } from "./file-sort";

/** Fixed row height in px (h-7) the virtualiser lays rows out with. */
export const ROW_HEIGHT = 28;

const COL = {
  kind: "hidden @lg:block w-28 shrink-0 truncate",
  size: "w-20 shrink-0 text-right tabular-nums",
  modified: "hidden @sm:block w-32 shrink-0 text-right tabular-nums truncate",
} as const;

/** DOM id of a row, for the listbox's aria-activedescendant. */
export function rowId(listId: string, index: number): string {
  return `${listId}-row-${index}`;
}

export interface FileRowHandlers {
  onRowClick: (index: number, e: React.MouseEvent) => void;
  onRowDoubleClick: (index: number) => void;
  onRowContextMenu: (index: number, e: React.MouseEvent) => void;
  onRowDragStart: (index: number, e: React.DragEvent) => void;
}

interface FileRowProps extends FileRowHandlers {
  entry: FsEntry;
  index: number;
  listId: string;
  selected: boolean;
  /** The keyboard's row; drawn with a ring while the list has focus. */
  focused: boolean;
  listHasFocus: boolean;
  /** Offset from the top of the list, from the virtualiser. */
  top: number;
  /** Changes once a minute so "Today" and "Yesterday" stay true. */
  now: number;
}

export const FileRow = React.memo(function FileRow({
  entry,
  index,
  listId,
  selected,
  focused,
  listHasFocus,
  top,
  now,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onRowDragStart,
}: FileRowProps) {
  const hidden = entry.name.startsWith(".");
  return (
    <div
      id={rowId(listId, index)}
      role="option"
      aria-selected={selected}
      data-selected={selected}
      data-selection-focused={listHasFocus}
      data-index={index}
      draggable
      onDragStart={(e) => onRowDragStart(index, e)}
      onClick={(e) => onRowClick(index, e)}
      onDoubleClick={() => onRowDoubleClick(index)}
      onContextMenu={(e) => onRowContextMenu(index, e)}
      style={{ transform: `translateY(${top}px)`, height: ROW_HEIGHT }}
      className={cn(
        "selectable-row selectable-row-dense absolute left-0 right-0 top-0 flex items-center gap-3 px-3 text-xs text-primary cursor-default select-none",
        focused && listHasFocus && "outline-2 -outline-offset-2 outline-accent rounded-[4px]",
      )}
    >
      <div className={cn("flex items-center gap-2 flex-1 min-w-0", hidden && "opacity-60")}>
        {entry.isDir ? (
          <FolderIcon className="size-4 shrink-0 text-support-blue" aria-hidden="true" />
        ) : entry.symlink ? (
          <LinkIcon className="size-4 shrink-0 text-tertiary" aria-hidden="true" />
        ) : (
          <FileIcon className="size-4 shrink-0 text-secondary" aria-hidden="true" />
        )}
        <span className="truncate">{entry.name}</span>
      </div>
      <span className={cn(COL.kind, "text-tertiary")}>{kindOf(entry)}</span>
      <span className={cn(COL.size, "text-tertiary")}>{entry.isDir ? "—" : formatBytes(entry.size)}</span>
      <span className={cn(COL.modified, "text-tertiary")} title={formatFullDate(entry.mtime)}>
        {formatModified(entry.mtime, now)}
      </span>
    </div>
  );
});

const HEADERS: Array<{ key: SortKey; label: string; className: string }> = [
  { key: "name", label: "Name", className: "flex-1 min-w-0" },
  { key: "kind", label: "Kind", className: COL.kind },
  { key: "size", label: "Size", className: COL.size },
  { key: "modified", label: "Date Modified", className: COL.modified },
];

/** Clickable column headings; the sorted one shows its direction. */
export const FileListHeader = React.memo(function FileListHeader({
  sort,
  onSort,
}: {
  sort: SortOrder;
  onSort: (key: SortKey) => void;
}) {
  return (
    <div className="flex items-center gap-3 px-3 h-6 shrink-0 border-b border-separator text-[11px] text-tertiary select-none">
      {HEADERS.map((h) => {
        const active = sort.key === h.key;
        const Arrow = sort.direction === "asc" ? ChevronUpIcon : ChevronDownIcon;
        return (
          // The cell carries the column's width/visibility classes; the button inside fills it.
          <span key={h.key} className={h.className}>
            <button
              type="button"
              onClick={() => onSort(h.key)}
              className={cn(
                "flex w-full items-center gap-0.5 h-5 rounded-[4px] hover:text-primary focus-visible:outline-2 focus-visible:outline-accent",
                h.key === "name" ? "justify-start" : "justify-end",
                active && "text-secondary font-semibold",
              )}
            >
              <span className="truncate">{h.label}</span>
              {active && (
                <Arrow className="size-3 shrink-0" aria-label={sort.direction === "asc" ? "ascending" : "descending"} />
              )}
            </button>
          </span>
        );
      })}
    </div>
  );
});
