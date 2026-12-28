/**
 * Transfer queue store for this window: one module-level state (see
 * transfer-store.ts for the pure reducer), fed by the transfer:* events and
 * read through selector hooks, so a progress tick re-renders only what shows
 * that transfer (the queue panel and the header badge), never the file panes
 * or terminals of the session tab around them.
 *
 * Actions (startUpload, startDownload, startFolderTransfer, cancelTransfer,
 * clearCompleted) are plain module functions: stable identities, safe to pass
 * to memoised panes. Retrying lives in transfer-recovery.ts, since it may have
 * to reconnect first.
 */
import * as React from "react";
import { ipc } from "@renderer/lib/ipc";
import type { TransferDirection, TransferFileStamp, TransferFolderResult, TransferItem } from "@shared/ipc-contract";
import {
  EMPTY_TRANSFER_STATE,
  countPending,
  transfersReducer,
  type QueueItem,
  type SessionTransfers,
  type TransferAction,
  type TransferState,
} from "./transfer-store";

let state: TransferState = EMPTY_TRANSFER_STATE;
const listeners = new Set<() => void>();
const finishedListeners = new Set<(item: TransferItem) => void>();
const addedListeners = new Set<(item: QueueItem) => void>();
/**
 * Events for transfers we haven't added yet (an upload() reply racing its own
 * transfer:active/done, or main's list still on its way), oldest first.
 * Replayed once the transfer is added; bounded so stray ids from other
 * windows' transfers can't pile up.
 */
const early = new Map<string, TransferAction[]>();
const MAX_EARLY = 64;
/** Main's list has been asked for. Its answer may be older than events that beat it here, so none of those is dropped. */
let listing = false;
let started = false;

function emit() {
  for (const l of listeners) l();
}

function itemIn(s: TransferState, transferId: string): TransferItem | undefined {
  const sessionId = s.owners.get(transferId);
  return sessionId === undefined ? undefined : s.sessions.get(sessionId)?.get(transferId);
}

function trimEarly() {
  if (listing) return;
  for (const id of early.keys()) {
    if (early.size <= MAX_EARLY) return;
    early.delete(id);
  }
}

function rememberEarly(transferId: string, action: TransferAction) {
  const before = early.get(transferId) ?? [];
  // Only the latest progress counts.
  const kept = action.type === "progress" ? before.filter((a) => a.type !== "progress") : before;
  early.delete(transferId);
  early.set(transferId, [...kept, action]);
  trimEarly();
}

/** Keeps what `action` says about transfers that aren't here yet. */
function noteEarly(action: TransferAction) {
  switch (action.type) {
    case "active":
    case "progress":
    case "done":
    case "error":
      if (!state.owners.has(action.transferId)) rememberEarly(action.transferId, action);
      return;
    case "update":
      early.delete(action.item.transferId); // queued afresh: earlier events were about the last attempt
      return;
    case "remove":
      // Even known ones: a list made before the removal would bring them back.
      if (listing) for (const id of action.transferIds) rememberEarly(id, { type: "remove", transferIds: [id] });
      return;
  }
}

function replayEarly(transferId: string) {
  const actions = early.get(transferId);
  if (!actions) return;
  early.delete(transferId);
  for (const action of actions) {
    // Main's list can already be further along than a progress event sent before it.
    if (action.type === "progress" && action.transferred < (itemIn(state, transferId)?.transferred ?? 0)) continue;
    dispatch(action);
  }
}

/** Main's answer to transfer:list, then whatever happened to those transfers while it was on its way. */
function addListed(items: readonly QueueItem[]) {
  dispatch({ type: "addMany", items });
  listing = false;
  for (const id of [...early.keys()]) if (state.owners.has(id)) replayEarly(id);
  trimEarly();
}

function dispatch(action: TransferAction): void {
  noteEarly(action);
  const prev = state;
  const next = transfersReducer(prev, action);
  if (next === prev) return;
  state = next;
  emit();

  if (action.type === "add") {
    for (const l of addedListeners) l(action.item);
    replayEarly(action.item.transferId);
  } else if (action.type === "done" || action.type === "error" || action.type === "cancel") {
    const item = itemIn(next, action.transferId) ?? itemIn(prev, action.transferId);
    if (item) for (const l of finishedListeners) l(item);
  }
}

function start() {
  if (started) return;
  started = true;
  ipc.transfer.onQueued((item) => dispatch({ type: "add", item }));
  ipc.transfer.onUpdated((item) => dispatch({ type: "update", item }));
  ipc.transfer.onRemoved(({ transferIds }) => dispatch({ type: "remove", transferIds }));
  ipc.transfer.onActive(({ transferId }) => dispatch({ type: "active", transferId }));
  ipc.transfer.onProgress(({ transferId, transferred, total, bytesPerSec }) =>
    dispatch({ type: "progress", transferId, transferred, total, bytesPerSec }),
  );
  ipc.transfer.onDone(({ transferId }) => dispatch({ type: "done", transferId }));
  ipc.transfer.onError((event) => dispatch({ type: "error", ...event }));
  // Those from before this window opened, and those interrupted in the last run.
  listing = true;
  void ipc.transfer
    .list()
    .then(addListed)
    .catch((err: unknown) => {
      listing = false;
      trimEarly();
      console.error("Couldn't list transfers", err);
    });
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ── Selector hooks ───────────────────────────────────────────────────────────

const arrays = new WeakMap<SessionTransfers, QueueItem[]>();
const EMPTY: QueueItem[] = [];

function asArray(items: SessionTransfers | undefined): QueueItem[] {
  if (!items) return EMPTY;
  let list = arrays.get(items);
  if (!list) {
    list = Array.from(items.values());
    arrays.set(items, list);
  }
  return list;
}

/** Every transfer of one session, oldest first. Re-renders only when that session's transfers change. */
export function useSessionTransfers(sessionId: string): QueueItem[] {
  return React.useSyncExternalStore(subscribe, () => asArray(state.sessions.get(sessionId)));
}

/** Queued plus running transfers in one session; a number, so ticks that don't change it don't re-render. */
export function useActiveTransferCount(sessionId: string): number {
  return React.useSyncExternalStore(subscribe, () => countPending(state.sessions.get(sessionId)));
}

let everyTransfer: { of: TransferState; items: QueueItem[] } = { of: state, items: EMPTY };

function allItems(): QueueItem[] {
  if (everyTransfer.of !== state) {
    everyTransfer = { of: state, items: Array.from(state.sessions.values()).flatMap((items) => asArray(items)) };
  }
  return everyTransfer.items;
}

/** Every transfer of every session and window. Re-renders on each progress tick. */
export function useAllTransfers(): QueueItem[] {
  return React.useSyncExternalStore(subscribe, allItems);
}

/** A string derived from every transfer; re-renders only when it changes (the status bar). */
export function useTransfersText(describe: (items: readonly QueueItem[]) => string): string {
  return React.useSyncExternalStore(subscribe, () => describe(allItems()));
}

/** Called with each transfer that finished, failed or was cancelled (see use-transfer-listing-refresh.ts). */
export function onTransferFinished(listener: (item: TransferItem) => void): () => void {
  start();
  finishedListeners.add(listener);
  return () => finishedListeners.delete(listener);
}

/** Called with each transfer that joins the queue (the queue panel opens itself on a session's first). */
export function onTransferAdded(listener: (item: QueueItem) => void): () => void {
  start();
  addedListeners.add(listener);
  return () => addedListeners.delete(listener);
}

// ── Actions ──────────────────────────────────────────────────────────────────

export interface StartTransferParams {
  sessionId: string;
  localPath: string;
  remotePath: string;
  name: string;
  /** The destination as shown to the user before starting: null for nothing there. */
  expectedDestination: TransferFileStamp | null;
}

function queuedItem(
  transferId: string,
  direction: TransferItem["direction"],
  params: StartTransferParams,
): TransferItem {
  return {
    transferId,
    sessionId: params.sessionId,
    direction,
    name: params.name,
    localPath: params.localPath,
    remotePath: params.remotePath,
    // Main queues transfers; transfer:active says when this one actually starts.
    status: "queued",
    transferred: 0,
    total: 0,
    bytesPerSec: 0,
  };
}

export async function startUpload(params: StartTransferParams): Promise<string> {
  start();
  const { transferId } = await ipc.transfer.upload({
    sessionId: params.sessionId,
    localPath: params.localPath,
    remotePath: params.remotePath,
    expectedDestination: params.expectedDestination,
  });
  dispatch({ type: "add", item: queuedItem(transferId, "upload", params) });
  return transferId;
}

export async function startDownload(params: StartTransferParams): Promise<string> {
  start();
  const { transferId } = await ipc.transfer.download({
    sessionId: params.sessionId,
    remotePath: params.remotePath,
    localPath: params.localPath,
    expectedDestination: params.expectedDestination,
  });
  dispatch({ type: "add", item: queuedItem(transferId, "download", params) });
  return transferId;
}

export interface StartFolderTransferParams {
  sessionId: string;
  direction: TransferDirection;
  /** The source folder and the destination folder itself (not its parent), as main expects. */
  localPath: string;
  remotePath: string;
  /** The user was shown that the destination folder exists and chose to replace what's in it. */
  replaceExisting: boolean;
}

/** Copies a whole folder; each file arrives as its own queued transfer, tagged with the folder it belongs to. */
export async function startFolderTransfer(params: StartFolderTransferParams): Promise<TransferFolderResult> {
  start();
  const { direction, ...request } = params;
  return direction === "upload" ? ipc.transfer.uploadFolder(request) : ipc.transfer.downloadFolder(request);
}

export async function cancelTransfer(transferId: string): Promise<void> {
  await ipc.transfer.cancel({ transferId });
  dispatch({ type: "cancel", transferId });
}

/** Drops finished and cancelled transfers, of one session or all; ones that need attention stay. */
export function clearCompleted(sessionId?: string): void {
  const sessionIds = sessionId === undefined ? [...state.sessions.keys()] : [sessionId];
  const canceled = sessionIds
    .flatMap((id) => asArray(state.sessions.get(id)))
    .filter((item) => item.status === "canceled")
    .map((item) => item.transferId);
  for (const id of sessionIds) dispatch({ type: "clearCompleted", sessionId: id });
  // Main keeps cancelled ones for a retry; finished ones it has already forgotten.
  void dismissTransfers(canceled);
}

/** Removes stopped transfers from the list for good, here and in main. */
export async function dismissTransfers(transferIds: readonly string[]): Promise<void> {
  if (transferIds.length === 0) return;
  await ipc.transfer.dismiss({ transferIds: [...transferIds] });
}

/** Keeps a tab's transfers with it when a reconnect in place changes its session id. */
export function moveTransfers(from: string, to: string): void {
  dispatch({ type: "moveSession", from, to });
}
