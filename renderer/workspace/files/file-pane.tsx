import * as React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button, Input, AlertDialog, Text, toast } from "@renderer/lib/ui";
import {
  AlertCircleIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  FolderInputIcon,
  FolderPlusIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
  StarIcon,
  UnplugIcon,
  XIcon,
  LaptopIcon,
  ServerIcon,
} from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { usePersistedState } from "@renderer/lib/hooks";
import { updatePreferences, usePreferences } from "@renderer/lib/preferences";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { friendlyFsError } from "@shared/error-message";
import type { FsEntry, SessionInfo } from "@shared/ipc-contract";
import { cn } from "@renderer/lib/cn";
import { Breadcrumbs } from "./breadcrumbs";
import { FilePreview } from "./file-preview";
import { openInEditor } from "@renderer/lib/editor-documents";
import { SearchDialog } from "./search-dialog";
import { FileListHeader, FileRow, ROW_HEIGHT, rowId } from "./file-row";
import { indexByPath, normalizeSort, sortEntries, toggleSort, visibleEntries, type SortKey } from "./file-sort";
import {
  TYPE_AHEAD_TIMEOUT_MS,
  clearSelection,
  clickRow,
  commandForKey,
  contextClickRow,
  findTypeAheadMatch,
  moveFocus,
  nextTypeAheadBuffer,
  selectAll,
  selectOnly,
  selectedInOrder,
  type FileListCommand,
} from "./file-selection";
import { useFileSelection } from "./use-file-selection";
import { deleteConfirmation, deleteReport, type DeleteFailure } from "./delete-text";
import { parentPath, resolveGoToPath } from "./last-folders";
import { folderName } from "@renderer/workspace/transfer-queue/transfer-destination";
import { registerPane, type PaneMenuAction } from "./pane-registry";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";
import { canReconnect, reconnectSession } from "./reconnect";
import { joinPath, type TransferSource } from "./transfer-plan";

// CodeMirror and its languages load only when someone opens Quick Edit.

const SEARCHABLE_PROTOCOLS: SessionInfo["protocol"][] = ["ftp", "ftps", "sftp", "ssh"];

/** Rows rendered beyond the visible ones, so fast scrolling doesn't show gaps. */
/** Quick Edit on a selection opens at most this many files at once. */
const MAX_QUICK_EDIT = 20;
const OVERSCAN = 12;
/** The list's vertical padding in px; the ".." row sits inside it. */
const LIST_PADDING = 4;
/** A menu action arriving this soon after the same key was handled in the list is the menu's echo of it. */
const MENU_ECHO_MS = 400;

/** In-app drags carry the dragged entries under a type naming the side they came from (types are all dragover can read). */
const dragType = (side: "local" | "remote") => `application/x-nexus-${side}-entries`;

interface DragPayload {
  sessionId: string;
  items: TransferSource[];
}

function parseDragPayload(raw: string): DragPayload | null {
  try {
    const data = JSON.parse(raw) as Partial<DragPayload>;
    if (typeof data.sessionId !== "string" || !Array.isArray(data.items)) return null;
    const items = data.items.filter(
      (i): i is TransferSource =>
        typeof i === "object" && i !== null && typeof i.path === "string" && typeof i.name === "string",
    );
    return { sessionId: data.sessionId, items: items.map((i) => ({ ...i, isDir: i.isDir === true })) };
  } catch {
    return null;
  }
}

/** Files and folders dragged in from Finder. Must run synchronously in the drop handler. */
function finderItems(dataTransfer: DataTransfer): TransferSource[] {
  const items: TransferSource[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (!file) continue;
    const path = window.nexusAPI.webUtils.getPathForFile(file);
    if (!path) continue;
    const isDir = item.webkitGetAsEntry()?.isDirectory ?? false;
    items.push({
      path,
      name: file.name,
      isDir,
      size: isDir ? undefined : file.size,
      mtime: file.lastModified || undefined,
    });
  }
  return items;
}

const toSource = (e: FsEntry): TransferSource => ({
  path: e.path,
  name: e.name,
  isDir: e.isDir,
  size: e.size,
  mtime: e.mtime,
});

/** The name without its extension, for preselecting in Rename (Finder does the same). */
function stemLength(name: string, isDir: boolean): number {
  if (isDir) return name.length;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

/** Ticks once a minute so "Today" / "Yesterday" in the date column stay true. */
function useMinuteClock(): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Shows a spinner only if loading takes longer than 150 ms, so quick listings don't flash. */
function DelayedSpinner() {
  const [show, setShow] = React.useState(false);
  React.useEffect(() => {
    const timer = setTimeout(() => setShow(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="flex items-center justify-center h-24" aria-busy="true">
      {show && <Loader2Icon className="size-4 animate-spin text-tertiary" aria-label="Loading" />}
    </div>
  );
}

export interface FilePaneHandle {
  /** Moves keyboard focus into the list (Tab from the other pane). */
  focus: () => void;
  /** Current selection in this pane, in list order. */
  getSelectedFiles: () => FsEntry[];
}

interface FilePaneProps {
  mode: "local" | "remote";
  path: string;
  /** Where the Home breadcrumb goes: the session's home folder, or the local home. */
  homePath: string;
  onNavigate: (path: string) => void;
  sessionId: string;
  protocol: SessionInfo["protocol"];
  /** Connection profile this session was opened from, if any — gates bookmarks/recents (see remote-places-store.ts). */
  profileId?: string | null;
  /** Names the server in the remote delete confirmation. */
  hostLabel?: string;
  /** Sends entries of this pane to the other side (Upload / Download). Absent: no transfer actions. */
  onTransfer?: (items: TransferSource[]) => void;
  /** The folder onTransfer sends to, given while its own pane is hidden so the menu can name it. */
  transferFolder?: string;
  /** Entries dropped here from the other side (or Finder, on the remote pane), to transfer into this folder. */
  onReceive?: (items: TransferSource[]) => void;
  onSyncFolder?: (entry: FsEntry) => void;
  onCanCompare?: (items: FsEntry[], side: "local" | "remote") => boolean;
  onCompare?: (items: FsEntry[], side: "local" | "remote") => void;
  /** Tab in the list: focus the other pane of the dual view. */
  onSwitchPane?: () => void;
  handleRef?: React.Ref<FilePaneHandle>;
}

/**
 * One side of the file browser (or the Files sidebar's remote browser), with
 * Finder's list-view keys (file-selection.ts), sortable columns, a hidden-files
 * toggle and one confirmation for every delete. Memoised; callers pass stable
 * handlers. The list is virtualised (@tanstack/react-virtual, fixed
 * ROW_HEIGHT): only the rows in view exist in the DOM, however big the folder.
 * The scroll container is the focusable listbox and points at the focused row
 * with aria-activedescendant.
 */
export const FilePane = React.memo(function FilePane({
  mode,
  path,
  homePath,
  onNavigate,
  sessionId,
  protocol,
  profileId,
  hostLabel,
  onTransfer,
  transferFolder,
  onReceive,
  onSyncFolder,
  onCanCompare,
  onCompare,
  onSwitchPane,
  handleRef,
}: FilePaneProps) {
  const qc = useQueryClient();
  const queryKey = React.useMemo(
    () => (mode === "local" ? ["local", path] : ["remote", sessionId, path]),
    [mode, path, sessionId],
  );
  const listId = React.useId();
  const now = useMinuteClock();

  const [pathInput, setPathInput] = React.useState(path);
  const [renameTarget, setRenameTarget] = React.useState<FsEntry | null>(null);
  const [renameTo, setRenameTo] = React.useState("");
  const [deleteTargets, setDeleteTargets] = React.useState<FsEntry[] | null>(null);
  const [showMkdir, setShowMkdir] = React.useState(false);
  const [mkdirName, setMkdirName] = React.useState("");
  const [showGoTo, setShowGoTo] = React.useState(false);
  const [goToInput, setGoToInput] = React.useState("");
  const [filter, setFilter] = React.useState("");
  const [showFilter, setShowFilter] = React.useState(false);
  const [isDragOver, setIsDragOver] = React.useState(false);
  const [listHasFocus, setListHasFocus] = React.useState(false);
  const [previewEntry, setPreviewEntry] = React.useState<FsEntry | null>(null);
  const [showSearch, setShowSearch] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const filterRef = React.useRef<HTMLInputElement>(null);
  const typeAhead = React.useRef({ text: "", at: 0 });
  /** A path to select once it shows up in the listing (after rename, mkdir, going up a level). */
  const pendingSelect = React.useRef<string | null>(null);
  /**
   * ⌘↑, ⇧⌘G and ⌘F reach the pane twice, as a keydown and as the app menu's action, in an order
   * that depends on Electron. Whichever arrives first acts; the other, within MENU_ECHO_MS, is its echo.
   */
  const pendingEcho = React.useRef<{ type: string; from: "key" | "menu"; at: number } | null>(null);
  const isEchoOf = (type: string, from: "key" | "menu"): boolean => {
    const now = performance.now();
    const pending = pendingEcho.current;
    if (pending && pending.type === type && pending.from !== from && now - pending.at < MENU_ECHO_MS) {
      pendingEcho.current = null;
      return true;
    }
    pendingEcho.current = { type, from, at: now };
    return false;
  };

  const isRemote = mode === "remote";
  const searchable = isRemote && SEARCHABLE_PROTOCOLS.includes(protocol);
  const supportsContentSearch = protocol === "sftp" || protocol === "ssh";
  const placesEnabled = isRemote && !!profileId;
  const showHidden = usePreferences((p) => p.files.showHiddenFiles);
  const [storedSort, setStoredSort] = usePersistedState<unknown>(`nexus:files:sort:${mode}`, null);
  const sort = React.useMemo(() => normalizeSort(storedSort), [storedSort]);

  const bookmarksQuery = useQuery({
    queryKey: ["remotePlaces:bookmarks", profileId],
    queryFn: () => ipc.remotePlaces.listBookmarks({ profileId: profileId! }),
    enabled: placesEnabled,
    staleTime: 5_000,
  });

  const recentsQuery = useQuery({
    queryKey: ["remotePlaces:recents", profileId],
    queryFn: () => ipc.remotePlaces.listRecents({ profileId: profileId! }),
    enabled: placesEnabled,
    staleTime: 5_000,
  });

  // Every remote navigation on a profile-backed session updates its recents list.
  React.useEffect(() => {
    if (!placesEnabled) return;
    void ipc.remotePlaces
      .recordVisit({ profileId: profileId!, path })
      .then(() => qc.invalidateQueries({ queryKey: ["remotePlaces:recents", profileId] }))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placesEnabled, profileId, path]);

  async function handlePlacesMenu() {
    if (!profileId) return;
    const bookmarks = bookmarksQuery.data?.bookmarks ?? [];
    const recents = (recentsQuery.data?.recents ?? []).filter((p) => p !== path);
    const isBookmarked = bookmarks.some((b) => b.path === path);

    const CMD_TOGGLE_BOOKMARK = 1;
    const CMD_BOOKMARK_BASE = 100;
    const CMD_RECENT_BASE = 100 + bookmarks.length;

    const items: Array<{ label?: string; commandId?: number; type?: "separator" }> = [
      { label: isBookmarked ? "Remove Bookmark" : "Bookmark This Folder", commandId: CMD_TOGGLE_BOOKMARK },
    ];
    if (bookmarks.length > 0) {
      items.push({ type: "separator" });
      bookmarks.forEach((b, i) => items.push({ label: `★ ${b.path}`, commandId: CMD_BOOKMARK_BASE + i }));
    }
    if (recents.length > 0) {
      items.push({ type: "separator" });
      recents.slice(0, 10).forEach((p, i) => items.push({ label: p, commandId: CMD_RECENT_BASE + i }));
    }

    const result = await window.nexusAPI.Menu.popup({ items });
    if (result.commandId === null) return;

    if (result.commandId === CMD_TOGGLE_BOOKMARK) {
      try {
        await (isBookmarked
          ? ipc.remotePlaces.removeBookmark({ profileId, path })
          : ipc.remotePlaces.addBookmark({ profileId, path }));
      } catch (err) {
        toast.error("Couldn't update bookmarks", { description: friendlyFsError(err).title });
      }
      void qc.invalidateQueries({ queryKey: ["remotePlaces:bookmarks", profileId] });
      return;
    }
    if (result.commandId >= CMD_BOOKMARK_BASE && result.commandId < CMD_RECENT_BASE) {
      const target = bookmarks[result.commandId - CMD_BOOKMARK_BASE];
      if (target) onNavigate(target.path);
      return;
    }
    const target = recents[result.commandId - CMD_RECENT_BASE];
    if (target) onNavigate(target);
  }

  // Keep the path field in step with navigation; a new folder starts unfiltered at the top.
  React.useEffect(() => {
    setPathInput(path);
    setFilter("");
    setShowFilter(false);
    typeAhead.current = { text: "", at: 0 };
    scrollRef.current?.scrollTo({ top: 0 });
  }, [path]);

  const listQuery = useQuery({
    queryKey,
    queryFn: () => (mode === "local" ? ipc.local.list({ path }) : ipc.remote.list({ sessionId, path })),
    retry: 1,
  });

  // Sorted once per listing and order, filtered once per toggle/filter: not once per render.
  const sorted = React.useMemo(() => sortEntries(listQuery.data?.entries ?? [], sort), [listQuery.data, sort]);
  const visible = React.useMemo(() => visibleEntries(sorted, showHidden, filter), [sorted, showHidden, filter]);
  const paths = React.useMemo(() => visible.map((e) => e.path), [visible]);
  const byPath = React.useMemo(() => indexByPath(visible), [visible]);
  const hiddenCount = showHidden || filter ? 0 : sorted.length - visible.length;

  const { state: sel, update } = useFileSelection(paths, `${mode}:${sessionId}:${path}`);
  const focusedIndex = sel.focused === null ? -1 : paths.indexOf(sel.focused);

  // Select whatever we were waiting for once it appears (renamed file, new folder, the folder we came up from).
  React.useEffect(() => {
    const target = pendingSelect.current;
    if (target && byPath.has(target)) {
      pendingSelect.current = null;
      update(() => selectOnly(target));
    }
  }, [byPath, update]);

  const showParent = path !== "/";
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
    paddingStart: LIST_PADDING + (showParent ? ROW_HEIGHT : 0),
    paddingEnd: LIST_PADDING,
  });

  // Keep the keyboard's row on screen.
  React.useEffect(() => {
    if (focusedIndex >= 0) virtualizer.scrollToIndex(focusedIndex, { align: "auto" });
  }, [focusedIndex, virtualizer]);

  const refresh = React.useCallback(() => void qc.invalidateQueries({ queryKey }), [qc, queryKey]);

  const focusList = useStableCallback(() => scrollRef.current?.focus({ preventScroll: true }));

  const navigateUp = useStableCallback(() => {
    if (path === "/") return;
    pendingSelect.current = path.replace(/\/+$/, "");
    onNavigate(parentPath(path));
  });

  const toggleHidden = useStableCallback(() => {
    updatePreferences({ files: { showHiddenFiles: !showHidden } }).catch((err) =>
      toast.error("Couldn't change the setting", { description: friendlyFsError(err).title }),
    );
  });

  const openFilter = useStableCallback(() => {
    setShowFilter(true);
    requestAnimationFrame(() => filterRef.current?.select());
  });

  const openGoTo = useStableCallback(() => {
    setGoToInput("");
    setShowGoTo(true);
  });

  const openNewFolder = useStableCallback(() => {
    setMkdirName("untitled folder");
    setShowMkdir(true);
  });

  const openRename = useStableCallback((entry: FsEntry) => {
    setRenameTo(entry.name);
    setRenameTarget(entry);
  });

  /** Folder → go in; file → Quick Look (as double-click always has). */
  const openEntry = useStableCallback((entry: FsEntry) => {
    if (entry.isDir) onNavigate(entry.path);
    else setPreviewEntry(entry);
  });

  // ── Menu actions (⌘↑, ⇧⌘G, ⌘F from the app menu) ─────────────────────────────
  const handleMenuAction = useStableCallback((action: PaneMenuAction) => {
    const type = { "enclosing-folder": "parent", "go-to-folder": "goToFolder", find: "find" }[action];
    if (isEchoOf(type, "menu")) return;
    if (action === "enclosing-folder") navigateUp();
    else if (action === "go-to-folder") openGoTo();
    else openFilter();
  });

  const registration = React.useRef<ReturnType<typeof registerPane> | null>(null);
  React.useEffect(() => {
    const reg = registerPane(listId, {
      preferred: isRemote,
      root: () => rootRef.current,
      onAction: handleMenuAction,
    });
    registration.current = reg;
    return () => reg.unregister();
  }, [listId, isRemote, handleMenuAction]);

  // ── Mutations ──────────────────────────────────────────────────────────────

  const mkdirMutation = useMutation({
    mutationFn: (name: string) => {
      const newPath = joinPath(path, name);
      return mode === "local" ? ipc.local.mkdir({ path: newPath }) : ipc.remote.mkdir({ sessionId, path: newPath });
    },
    onSuccess: (_data, name) => {
      pendingSelect.current = joinPath(path, name);
      refresh();
      setShowMkdir(false);
      focusList();
    },
    onError: (err) => toast.error("Couldn't create the folder", { description: friendlyFsError(err).title }),
  });

  const renameMutation = useMutation({
    mutationFn: ({ from, to }: { from: string; to: string }) =>
      mode === "local" ? ipc.local.rename({ from, to }) : ipc.remote.rename({ sessionId, from, to }),
    onSuccess: (_data, { to }) => {
      pendingSelect.current = to;
      refresh();
      setRenameTarget(null);
      focusList();
    },
    onError: (err) => toast.error("Couldn't rename", { description: friendlyFsError(err).title }),
  });

  function submitRename() {
    if (!renameTarget) return;
    const name = renameTo.trim();
    if (!name || name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    if (name.includes("/")) {
      toast.error("Names can't contain “/”");
      return;
    }
    renameMutation.mutate({ from: renameTarget.path, to: joinPath(parentPath(renameTarget.path), name) });
  }

  function submitMkdir() {
    const name = mkdirName.trim();
    if (!name) return;
    if (name.includes("/")) {
      toast.error("Names can't contain “/”");
      return;
    }
    mkdirMutation.mutate(name);
  }

  async function runDelete(entries: FsEntry[]) {
    const failures: DeleteFailure[] = [];
    for (const entry of entries) {
      try {
        await (mode === "local"
          ? ipc.local.delete({ path: entry.path, isDir: entry.isDir })
          : ipc.remote.delete({ sessionId, path: entry.path, isDir: entry.isDir }));
      } catch (err) {
        failures.push({ name: entry.name, message: friendlyFsError(err).title });
      }
    }
    refresh();
    const report = deleteReport(mode, entries.length, failures);
    if (report) toast.error(report.title, { description: report.description, duration: 12_000 });
    focusList();
  }

  async function handleEditExternal(entry: FsEntry) {
    try {
      await ipc.edit.open({ sessionId, path: entry.path });
      toast.success(`Opened “${entry.name}” — changes save back to the server`);
    } catch (err) {
      toast.error(`Couldn't open “${entry.name}”`, { description: friendlyFsError(err).title });
    }
  }

  /** Finder-style "Upload…": pick files and folders, then send them like a drop. */
  async function pickAndUpload() {
    if (!onReceive) return;
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Upload",
      buttonLabel: "Upload",
      properties: ["openFile", "openDirectory", "multiSelections"],
    });
    if (result.canceled || result.filePaths.length === 0) return;
    // All picks share a folder: list it once to learn which are folders.
    const folder = parentPath(result.filePaths[0]);
    let listed = new Map<string, FsEntry>();
    try {
      listed = new Map((await ipc.local.list({ path: folder })).entries.map((e) => [e.path, e]));
    } catch {
      // Unknown kinds are treated as files; main reports anything it can't read.
    }
    onReceive(
      result.filePaths.map((p) => {
        const entry = listed.get(p);
        return entry ? toSource(entry) : { path: p, name: p.slice(p.lastIndexOf("/") + 1), isDir: false };
      }),
    );
  }

  const selectedEntries = React.useCallback(
    (): FsEntry[] =>
      selectedInOrder(sel, paths)
        .map((p) => byPath.get(p))
        .filter((e): e is FsEntry => !!e),
    [byPath, paths, sel],
  );
  React.useImperativeHandle(handleRef, () => ({ focus: focusList, getSelectedFiles: selectedEntries }), [
    focusList,
    selectedEntries,
  ]);

  // ── Keyboard ───────────────────────────────────────────────────────────────

  const runCommand = useStableCallback((command: FileListCommand) => {
    const focusedEntry = sel.focused ? byPath.get(sel.focused) : undefined;
    switch (command.type) {
      case "move":
        update((s) => moveFocus(s, paths, command.target, command.extend));
        break;
      case "page": {
        const rows = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? ROW_HEIGHT) / ROW_HEIGHT) - 1);
        update((s) => moveFocus(s, paths, { by: command.direction * rows }, command.extend));
        break;
      }
      case "selectAll":
        update((s) => selectAll(s, paths));
        break;
      case "clear":
        update(clearSelection);
        break;
      case "rename": {
        const target = focusedEntry && sel.selected.has(focusedEntry.path) ? focusedEntry : selectedEntries()[0];
        if (target) openRename(target);
        break;
      }
      case "open":
        if (focusedEntry) openEntry(focusedEntry);
        break;
      case "parent":
        navigateUp();
        break;
      case "delete": {
        const targets = selectedEntries();
        if (targets.length > 0) setDeleteTargets(targets);
        break;
      }
      case "preview":
        if (previewEntry) setPreviewEntry(null);
        else if (focusedEntry && !focusedEntry.isDir) setPreviewEntry(focusedEntry);
        break;
      case "switchPane":
        onSwitchPane?.();
        break;
      case "toggleHidden":
        toggleHidden();
        break;
      case "find":
        openFilter();
        break;
      case "goToFolder":
        openGoTo();
        break;
      case "typeAhead": {
        typeAhead.current = nextTypeAheadBuffer(typeAhead.current, command.char, performance.now());
        const index = findTypeAheadMatch(
          visible.map((e) => e.name),
          typeAhead.current.text,
          focusedIndex,
        );
        if (index !== null) update(() => selectOnly(paths[index]));
        break;
      }
    }
  });

  function handleListKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.target !== e.currentTarget) return;
    const typing = typeAhead.current.text !== "" && performance.now() - typeAhead.current.at <= TYPE_AHEAD_TIMEOUT_MS;
    const command = commandForKey(e, typing);
    if (!command) return;
    if (command.type === "switchPane" && !onSwitchPane) return; // single pane: Tab moves on as usual
    e.preventDefault();
    if (
      (command.type === "parent" || command.type === "goToFolder" || command.type === "find") &&
      isEchoOf(command.type, "key")
    )
      return;
    runCommand(command);
  }

  // ── Row handlers ───────────────────────────────────────────────────────────
  // Stable identities (useStableCallback) taking the row index, so memoised
  // FileRows only re-render when their own entry, selection or focus changes.

  const handleRowClick = useStableCallback((index: number, e: React.MouseEvent) => {
    update((s) => clickRow(s, paths, index, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey }));
  });

  const handleRowDoubleClick = useStableCallback((index: number) => {
    const entry = visible[index];
    if (entry) openEntry(entry);
  });

  const handleSort = useStableCallback((key: SortKey) => setStoredSort(toggleSort(sort, key)));

  const handleRowContextMenu = useStableCallback(async (index: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation(); // not the empty-space menu
    const entry = visible[index];
    if (!entry) return;

    // Right-clicking outside the selection selects just that entry (Finder); inside a multi-selection keeps it.
    const active = sel.selected.has(entry.path) ? selectedEntries() : [entry];
    update((s) => contextClickRow(s, entry.path));
    const multi = active.length > 1;
    const transferTo = transferFolder ? ` to “${folderName(transferFolder)}”` : "";
    const transferLabel = `${isRemote ? "Download" : "Upload"}${transferTo}`;
    const deleteLabel = mode === "local" ? "Move to Bin" : "Delete";

    const CMD = {
      open: 1,
      preview: 2,
      quickEdit: 3,
      editExternal: 4,
      transfer: 5,
      rename: 6,
      delete: 7,
      sync: 8,
      mkdir: 9,
      toggleHidden: 10,
      compare: 11,
    } as const;

    const items: Array<{ label?: string; commandId?: number; type?: "separator" }> = [];
    const canCompare = onCanCompare?.(active, mode) ?? false;
    if (!multi) {
      if (entry.isDir) {
        items.push({ label: "Open", commandId: CMD.open });
        if (onSyncFolder) items.push({ label: "Sync This Folder…", commandId: CMD.sync });
      } else {
        items.push({ label: "Quick Look", commandId: CMD.preview });
        if (isRemote) {
          items.push({ label: "Quick Edit", commandId: CMD.quickEdit });
          items.push({ label: "Edit in Default App", commandId: CMD.editExternal });
        }
      }
      items.push({ type: "separator" });
    }
    if (canCompare) {
      items.push({ label: "Compare", commandId: CMD.compare });
      items.push({ type: "separator" });
    }
    if (multi && isRemote && active.length <= MAX_QUICK_EDIT && active.every((e) => !e.isDir)) {
      items.push({ label: `Quick Edit ${active.length} Files`, commandId: CMD.quickEdit });
      items.push({ type: "separator" });
    }
    if (onTransfer) {
      items.push({ label: multi ? `${transferLabel} ${active.length} Items` : transferLabel, commandId: CMD.transfer });
      items.push({ type: "separator" });
    }
    if (!multi) items.push({ label: "Rename…", commandId: CMD.rename });
    items.push({
      label: multi ? `${deleteLabel} (${active.length} Items)…` : `${deleteLabel}…`,
      commandId: CMD.delete,
    });
    items.push({ type: "separator" });
    items.push({ label: "New Folder…", commandId: CMD.mkdir });
    items.push({ label: showHidden ? "Hide Hidden Files" : "Show Hidden Files", commandId: CMD.toggleHidden });

    const result = await window.nexusAPI.Menu.popup({ items });
    switch (result.commandId) {
      case CMD.open:
        onNavigate(entry.path);
        break;
      case CMD.preview:
        setPreviewEntry(entry);
        break;
      case CMD.editExternal:
        void handleEditExternal(entry);
        break;
      case CMD.quickEdit:
        for (const file of active) openInEditor(sessionId, file.path);
        break;
      case CMD.compare:
        onCompare?.(active, mode);
        break;
      case CMD.transfer:
        onTransfer?.(active.map(toSource));
        break;
      case CMD.rename:
        openRename(entry);
        break;
      case CMD.delete:
        setDeleteTargets(active);
        break;
      case CMD.mkdir:
        openNewFolder();
        break;
      case CMD.sync:
        onSyncFolder?.(entry);
        break;
      case CMD.toggleHidden:
        toggleHidden();
        break;
    }
  });

  async function handleEmptyContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    update(clearSelection);
    const CMD = { mkdir: 1, upload: 2, refresh: 3, toggleHidden: 4, goTo: 5 } as const;
    const items: Array<{ label?: string; commandId?: number; type?: "separator" }> = [
      { label: "New Folder…", commandId: CMD.mkdir },
    ];
    if (isRemote && onReceive) items.push({ label: "Upload…", commandId: CMD.upload });
    items.push({ type: "separator" });
    items.push({ label: "Go to Folder…", commandId: CMD.goTo });
    items.push({ label: "Refresh", commandId: CMD.refresh });
    items.push({ label: showHidden ? "Hide Hidden Files" : "Show Hidden Files", commandId: CMD.toggleHidden });
    const result = await window.nexusAPI.Menu.popup({ items });
    switch (result.commandId) {
      case CMD.mkdir:
        openNewFolder();
        break;
      case CMD.upload:
        void pickAndUpload();
        break;
      case CMD.goTo:
        openGoTo();
        break;
      case CMD.refresh:
        refresh();
        break;
      case CMD.toggleHidden:
        toggleHidden();
        break;
    }
  }

  const handleRowDragStart = useStableCallback((index: number, e: React.DragEvent) => {
    const entry = visible[index];
    if (!entry) return;
    // Dragging a selected row drags the whole selection.
    const items = sel.selected.has(entry.path) ? selectedEntries() : [entry];
    e.dataTransfer.effectAllowed = "copy";
    e.dataTransfer.setData(
      dragType(mode),
      JSON.stringify({ sessionId, items: items.map(toSource) } satisfies DragPayload),
    );
    // Lets Chromium drag a remote file straight out to Finder: it fetches
    // nexus-drag://<sessionId>/<path> only once the OS drop target accepts it.
    if (isRemote && items.length === 1 && !entry.isDir) {
      e.dataTransfer.setData(
        "DownloadURL",
        `application/octet-stream:${entry.name}:nexus-drag://${sessionId}/${encodeURIComponent(entry.path)}`,
      );
    }
  });

  // ── Drop target (the whole pane) ───────────────────────────────────────────

  const otherSide = isRemote ? "local" : "remote";
  function acceptsDrag(e: React.DragEvent): boolean {
    if (!onReceive) return false;
    const types = e.dataTransfer.types;
    return types.includes(dragType(otherSide)) || (isRemote && types.includes("Files"));
  }

  function handleDragOver(e: React.DragEvent) {
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  }

  function handleDragLeave(e: React.DragEvent) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false);
  }

  function handleDrop(e: React.DragEvent) {
    setIsDragOver(false);
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    const raw = e.dataTransfer.getData(dragType(otherSide));
    if (raw) {
      const payload = parseDragPayload(raw);
      // Remote entries only make sense for this session's own local pane.
      if (!payload || (otherSide === "remote" && payload.sessionId !== sessionId)) return;
      if (payload.items.length > 0) onReceive?.(payload.items);
      return;
    }
    const fromFinder = finderItems(e.dataTransfer);
    if (fromFinder.length > 0) onReceive?.(fromFinder);
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  const virtualRows = virtualizer.getVirtualItems();
  const error = listQuery.isError ? friendlyFsError(listQuery.error) : null;
  const deleteText = deleteTargets ? deleteConfirmation(mode, deleteTargets, hostLabel) : null;
  const hasRows = !listQuery.isPending && !error && visible.length > 0;

  let body: React.ReactNode;
  if (listQuery.isPending) {
    body = <DelayedSpinner />;
  } else if (error) {
    const disconnected = error.kind === "disconnected";
    const canGoHome = (error.kind === "not-found" || error.kind === "permission") && path !== homePath;
    body = (
      <div role="alert" className="flex flex-col items-center gap-2 p-6 text-center">
        {disconnected ? (
          <UnplugIcon className="size-5 text-tertiary" aria-hidden="true" />
        ) : (
          <AlertCircleIcon className="size-5 text-tertiary" aria-hidden="true" />
        )}
        <Text variant="small" color="secondary" className="max-w-xs select-text">
          {error.title}
        </Text>
        <div className="flex items-center gap-2 mt-1">
          {disconnected && canReconnect(sessionId) ? (
            <Button variant="accent" size="small" onClick={() => reconnectSession(sessionId)}>
              Reconnect
            </Button>
          ) : (
            <Button variant="filled" size="small" onClick={() => void listQuery.refetch()}>
              Try Again
            </Button>
          )}
          {canGoHome && (
            <Button variant="transparent" size="small" onClick={() => onNavigate(homePath)}>
              Go Home
            </Button>
          )}
        </div>
      </div>
    );
  } else if (visible.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-2 p-8 text-center">
        <Text variant="small" color="secondary">
          {filter ? `No items match “${filter}”` : "This folder is empty"}
        </Text>
        {!filter && onReceive && (
          <Text variant="small" color="tertiary">
            {isRemote ? "Drop files here to upload." : "Drop files from the remote pane here to download."}
          </Text>
        )}
        {hiddenCount > 0 && (
          <Button variant="transparent" size="small" onClick={toggleHidden}>
            Show {hiddenCount} hidden item{hiddenCount === 1 ? "" : "s"}
          </Button>
        )}
      </div>
    );
  } else {
    body = (
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {showParent && (
          // Mouse shortcut only; the keyboard has ⌘↑.
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="absolute left-0 right-0 flex items-center gap-2 px-3 hover:bg-control-subtle text-left"
            style={{ top: LIST_PADDING, height: ROW_HEIGHT }}
            onMouseDown={(e) => e.preventDefault()} // keep focus on the list
            onClick={navigateUp}
          >
            <FolderIcon className="size-4 text-tertiary shrink-0" />
            <Text variant="small" color="tertiary">
              ..
            </Text>
          </button>
        )}
        {virtualRows.map((row) => {
          const entry = visible[row.index];
          return (
            <FileRow
              key={entry.path}
              entry={entry}
              index={row.index}
              listId={listId}
              top={row.start}
              now={now}
              selected={sel.selected.has(entry.path)}
              focused={row.index === focusedIndex}
              listHasFocus={listHasFocus}
              onRowClick={handleRowClick}
              onRowDoubleClick={handleRowDoubleClick}
              onRowContextMenu={handleRowContextMenu}
              onRowDragStart={handleRowDragStart}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={cn(
        "@container h-full flex flex-col transition-colors",
        isDragOver && "bg-accent/5 ring-2 ring-inset ring-focus",
      )}
      onFocus={() => registration.current?.noteFocus()}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Header */}
      <div className="flex items-center gap-1 px-2 py-1 border-b border-separator bg-chrome">
        <div className="flex items-center gap-1 shrink-0">
          {mode === "local" ? (
            <LaptopIcon className="size-3.5 text-support-green" aria-hidden="true" />
          ) : (
            <ServerIcon className="size-3.5 text-support-blue" aria-hidden="true" />
          )}
          <Text variant="small-strong" color="secondary" className="@xs:hidden @sm:block">
            {mode === "local" ? "This Mac" : "Server"}
          </Text>
        </div>
        <div className="flex-1 min-w-0 mx-1">
          <Input
            size="small"
            variant="filled"
            value={pathInput}
            aria-label={`${mode === "local" ? "Local" : "Remote"} folder path`}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const target = resolveGoToPath(pathInput, path, homePath);
                if (target) onNavigate(target);
                focusList();
              } else if (e.key === "Escape") {
                setPathInput(path);
                focusList();
              }
            }}
            onBlur={() => setPathInput(path)}
            className="@max-xs:hidden w-full font-mono text-xs"
          />
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {placesEnabled && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => void handlePlacesMenu()}
              aria-label="Bookmarks and recent locations"
            >
              <StarIcon
                className={cn(
                  "size-3.5",
                  bookmarksQuery.data?.bookmarks.some((b) => b.path === path)
                    ? "text-support-yellow"
                    : "text-secondary",
                )}
              />
            </Button>
          )}
          {searchable && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => setShowSearch(true)}
              aria-label="Search file and folder names or contents in this folder"
            >
              <SearchIcon className="size-3.5 text-secondary" />
            </Button>
          )}
          <Button
            variant="transparent"
            size="small"
            iconOnly
            onClick={toggleHidden}
            aria-pressed={showHidden}
            aria-label={showHidden ? "Hide hidden files" : "Show hidden files"}
            title={showHidden ? "Hide Hidden Files (⇧⌘.)" : "Show Hidden Files (⇧⌘.)"}
          >
            {showHidden ? (
              <EyeIcon className="size-3.5 text-secondary" />
            ) : (
              <EyeOffIcon className="size-3.5 text-secondary" />
            )}
          </Button>
          <Button variant="transparent" size="small" iconOnly onClick={openNewFolder} aria-label="New folder">
            <FolderPlusIcon className="size-3.5 text-secondary" />
          </Button>
          <Button variant="transparent" size="small" iconOnly onClick={refresh} aria-label="Refresh">
            <RefreshCwIcon className={cn("size-3.5 text-secondary", listQuery.isFetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Breadcrumbs */}
      <div className="flex items-center border-b border-separator">
        <div className="min-w-0 flex-1">
          <Breadcrumbs path={path} homePath={homePath} onNavigate={onNavigate} />
        </div>
        {/* Stands in for the path box, which has no room in a narrow pane. */}
        <Button
          variant="transparent"
          size="small"
          iconOnly
          onClick={openGoTo}
          aria-label="Type a folder path"
          title="Go to Folder… (⇧⌘G)"
          className="mr-2 shrink-0 @xs:hidden"
        >
          <FolderInputIcon className="size-3.5 text-secondary" />
        </Button>
      </div>

      {/* Name filter (⌘F) */}
      {showFilter && (
        <div className="flex items-center gap-1 px-2 py-1 border-b border-separator">
          <SearchIcon className="size-3.5 text-tertiary shrink-0" aria-hidden="true" />
          <input
            ref={filterRef}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFilter("");
                setShowFilter(false);
                focusList();
              } else if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                focusList();
                if (paths.length > 0) update(() => selectOnly(paths[0]));
              }
            }}
            placeholder="Filter names in this folder"
            aria-label="Filter names in this folder"
            className="flex-1 min-w-0 bg-transparent text-xs text-primary placeholder:text-tertiary outline-none"
          />
          <Button
            variant="transparent"
            size="small"
            iconOnly
            aria-label="Close filter"
            onClick={() => {
              setFilter("");
              setShowFilter(false);
              focusList();
            }}
          >
            <XIcon className="size-3.5 text-secondary" />
          </Button>
        </div>
      )}

      <FileListHeader sort={sort} onSort={handleSort} />

      {/* File list (virtualised: only the rows in view are in the DOM). The container is the listbox and holds focus. */}
      <div
        ref={scrollRef}
        tabIndex={0}
        role={hasRows ? "listbox" : "region"}
        aria-label={`${mode === "local" ? "Local" : "Remote"} files in ${path}`}
        aria-multiselectable={hasRows ? true : undefined}
        aria-activedescendant={hasRows && focusedIndex >= 0 ? rowId(listId, focusedIndex) : undefined}
        onKeyDown={handleListKeyDown}
        onFocus={(e) => {
          if (e.target === e.currentTarget) setListHasFocus(true);
        }}
        onBlur={(e) => {
          if (e.target === e.currentTarget) setListHasFocus(false);
        }}
        onContextMenu={(e) => void handleEmptyContextMenu(e)}
        onClick={(e) => {
          // A click on empty space below the rows clears the selection, as in Finder.
          if (!(e.target as HTMLElement).closest("[role=option], button")) update(clearSelection);
        }}
        className={cn(
          "flex-1 min-h-0 overflow-y-auto overflow-x-hidden outline-none",
          (focusedIndex < 0 || !hasRows) &&
            "focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/60",
        )}
      >
        {body}
      </div>

      {/* New folder */}
      <PaneDialog
        open={showMkdir}
        onOpenChange={setShowMkdir}
        title="New Folder"
        size="small"
        onSubmit={submitMkdir}
        footer={
          <>
            <PaneDialogClose asChild>
              <Button variant="filled">Cancel</Button>
            </PaneDialogClose>
            <Button variant="accent" type="submit" disabled={!mkdirName.trim() || mkdirMutation.isPending}>
              Create
            </Button>
          </>
        }
      >
        <div className="px-4 py-3">
          <Input
            autoFocus
            aria-label="Folder name"
            value={mkdirName}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setMkdirName(e.target.value)}
          />
        </div>
      </PaneDialog>

      {/* Rename */}
      {renameTarget && (
        <PaneDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setRenameTarget(null);
              focusList();
            }
          }}
          title={`Rename “${renameTarget.name}”`}
          size="small"
          onSubmit={submitRename}
          footer={
            <>
              <PaneDialogClose asChild>
                <Button variant="filled">Cancel</Button>
              </PaneDialogClose>
              <Button
                variant="accent"
                type="submit"
                disabled={!renameTo.trim() || renameTo === renameTarget.name || renameMutation.isPending}
              >
                Rename
              </Button>
            </>
          }
        >
          <div className="px-4 py-3">
            <Input
              autoFocus
              aria-label="New name"
              value={renameTo}
              onFocus={(e) => e.currentTarget.setSelectionRange(0, stemLength(renameTarget.name, renameTarget.isDir))}
              onChange={(e) => setRenameTo(e.target.value)}
            />
          </div>
        </PaneDialog>
      )}

      {/* Go to Folder (⇧⌘G) */}
      <PaneDialog
        open={showGoTo}
        onOpenChange={(open) => {
          setShowGoTo(open);
          if (!open) focusList();
        }}
        title="Go to Folder"
        description={`An absolute path, ~ for ${mode === "local" ? "your" : "the server's"} home folder, or a path relative to this one.`}
        size="medium"
        onSubmit={() => {
          const target = resolveGoToPath(goToInput, path, homePath);
          if (!target) return;
          setShowGoTo(false);
          onNavigate(target);
          focusList();
        }}
        footer={
          <>
            <PaneDialogClose asChild>
              <Button variant="filled">Cancel</Button>
            </PaneDialogClose>
            <Button variant="accent" type="submit" disabled={!goToInput.trim()}>
              Go
            </Button>
          </>
        }
      >
        <div className="px-4 py-3">
          <Input
            autoFocus
            aria-label="Folder path"
            placeholder={path}
            value={goToInput}
            onChange={(e) => setGoToInput(e.target.value)}
            className="font-mono text-xs"
          />
        </div>
      </PaneDialog>

      {/* File preview (Quick Look) */}
      {previewEntry && (
        <FilePreview
          mode={mode}
          sessionId={sessionId}
          entry={previewEntry}
          onClose={() => {
            setPreviewEntry(null);
            focusList();
          }}
        />
      )}

      {/* Remote content search */}
      {showSearch && (
        <SearchDialog
          sessionId={sessionId}
          rootPath={path}
          onClose={() => setShowSearch(false)}
          onOpenMatch={(match) => openInEditor(sessionId, match.path, { line: match.line, snippet: match.snippet })}
          onNavigate={onNavigate}
          supportsContent={supportsContentSearch}
        />
      )}

      {/* The one confirmation every delete goes through */}
      {deleteTargets && deleteText && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setDeleteTargets(null);
              focusList();
            }
          }}
          title={deleteText.title}
          description={deleteText.description}
          confirmLabel={deleteText.confirmLabel}
          confirmVariant={mode === "remote" ? "destructive" : "accent"}
          onConfirm={() => {
            const targets = deleteTargets;
            setDeleteTargets(null);
            void runDelete(targets);
          }}
        />
      )}
    </div>
  );
});
