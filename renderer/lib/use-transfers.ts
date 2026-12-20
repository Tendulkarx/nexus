/**
 * Transfer queue store for this window: one module-level state (see
 * transfer-store.ts for the pure reducer), fed by the transfer:* events and
 * read through selector hooks, so a progress tick re-renders only what shows
 * that transfer (the queue panel and the header badge), never the file panes
 * or terminals of the session tab around them.
 *
 * Actions (startUpload, startDownload, startFolderTransfer, retryTransfer,
 * cancelTransfer, clearCompleted) are plain module functions: stable
 * identities, safe to pass to memoised panes.
 */
import * as React from "react";
import { ipc } from "@renderer/lib/ipc";
import type { TransferDirection, TransferFolderResult, TransferItem } from "@shared/ipc-contract";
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
 * Folder-group tags for files main hasn't announced yet (transfer:queued
 * arriving after uploadFolder's reply). Applied on add; bounded.
 */
const pendingGroups = new Map<string, { groupId: string; groupName: string }>();
const MAX_PENDING_GROUPS = 20_000;
/**
 * Status events for transfers we haven't added yet (an upload() reply racing
 * its own transfer:active/done). Replayed on add; bounded so stray ids from
 * other windows' transfers can't pile up.
 */
const early = new Map<string, TransferAction>();
const MAX_EARLY = 64;
let started = false;

function emit() {
  for (const l of listeners) l();
}

function itemIn(s: TransferState, transferId: string): TransferItem | undefined {
  const sessionId = s.owners.get(transferId);
  return sessionId === undefined ? undefined : s.sessions.get(sessionId)?.get(transferId);
}

function rememberEarly(transferId: string, action: TransferAction) {
  early.delete(transferId);
  early.set(transferId, action);
  if (early.size > MAX_EARLY) early.delete(early.keys().next().value as string);
}

function dispatch(action: TransferAction): void {
  const prev = state;
  const next = transfersReducer(prev, action);
  if (next === prev) {
    if (
      (action.type === "active" || action.type === "done" || action.type === "error") &&
      !prev.owners.has(action.transferId)
    ) {
      rememberEarly(action.transferId, action);
    }
    return;
  }
  state = next;
  emit();

  if (action.type === "add") {
    for (const l of addedListeners) l(action.item);
    const pending = early.get(action.item.transferId);
    if (pending) {
      early.delete(action.item.transferId);
      dispatch(pending);
    }
  } else if (action.type === "done" || action.type === "error" || action.type === "cancel") {
    const item = itemIn(next, action.transferId) ?? itemIn(prev, action.transferId);
    if (item) for (const l of finishedListeners) l(item);
  }
}

function start() {
  if (started) return;
  started = true;
  ipc.transfer.onQueued((item) => {
    const group = pendingGroups.get(item.transferId);
    if (group) pendingGroups.delete(item.transferId);
    dispatch({ type: "add", item: group ? { ...item, ...group } : item });
  });
  ipc.transfer.onActive(({ transferId }) => dispatch({ type: "active", transferId }));
  ipc.transfer.onProgress(({ transferId, transferred, total, bytesPerSec }) =>
    dispatch({ type: "progress", transferId, transferred, total, bytesPerSec }),
  );
  ipc.transfer.onDone(({ transferId }) => dispatch({ type: "done", transferId }));
  ipc.transfer.onError(({ transferId, message }) => dispatch({ type: "error", transferId, message }));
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
  /** Heading for the group in the queue. */
  name: string;
}

/** Copies a whole folder; each file arrives as its own queued transfer, tagged with the group. */
export async function startFolderTransfer(params: StartFolderTransferParams): Promise<TransferFolderResult> {
  start();
  const request = { sessionId: params.sessionId, localPath: params.localPath, remotePath: params.remotePath };
  const result =
    params.direction === "upload"
      ? await ipc.transfer.uploadFolder(request)
      : await ipc.transfer.downloadFolder(request);
  const group = { groupId: result.groupId, groupName: params.name };
  dispatch({ type: "group", ...group, transferIds: result.transferIds });
  for (const id of result.transferIds) {
    if (state.owners.has(id)) continue;
    pendingGroups.set(id, group);
    if (pendingGroups.size > MAX_PENDING_GROUPS) pendingGroups.delete(pendingGroups.keys().next().value as string);
  }
  return result;
}

/** Starts a failed or cancelled transfer again (same source and target) and drops the old entry. */
export async function retryTransfer(item: QueueItem): Promise<string> {
  const params = { sessionId: item.sessionId, localPath: item.localPath, remotePath: item.remotePath, name: item.name };
  const transferId = item.direction === "upload" ? await startUpload(params) : await startDownload(params);
  if (item.groupId && item.groupName) {
    dispatch({ type: "group", groupId: item.groupId, groupName: item.groupName, transferIds: [transferId] });
  }
  dispatch({ type: "remove", transferId: item.transferId });
  return transferId;
}

export async function cancelTransfer(transferId: string): Promise<void> {
  await ipc.transfer.cancel({ transferId });
  dispatch({ type: "cancel", transferId });
}

/** Drops finished and cancelled transfers from a session's queue; failures stay. */
export function clearCompleted(sessionId: string): void {
  dispatch({ type: "clearCompleted", sessionId });
}
