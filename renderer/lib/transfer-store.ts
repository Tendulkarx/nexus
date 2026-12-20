/**
 * Pure transfer-queue state, keyed per session. Kept free of IPC and React so
 * it's unit-tested; lib/use-transfers.ts wraps it in a module store, wires the
 * transfer:* events to it and exposes selector hooks.
 *
 * Every action returns the same state object when it changes nothing
 * (unknown transfer ids, a repeated progress tick), so subscribers bail out
 * without re-rendering. Only the touched session's map is copied.
 */
import type { TransferItem, TransferStatus } from "@shared/ipc-contract";

/** Finished items kept per session; older done/canceled ones are dropped first, errors are never pruned. */
export const MAX_ITEMS_PER_SESSION = 200;

/** A transfer as the queue shows it: main's snapshot plus the folder transfer it belongs to, if any. */
export interface QueueItem extends TransferItem {
  /** transfer:uploadFolder / downloadFolder's groupId. */
  groupId?: string;
  /** The folder's name, for the group's heading. */
  groupName?: string;
}

export type SessionTransfers = ReadonlyMap<string, QueueItem>;

export interface TransferState {
  /** sessionId → transferId → item, in the order transfers were added. */
  readonly sessions: ReadonlyMap<string, SessionTransfers>;
  /** transferId → sessionId, since progress/done/error events carry only the transfer id. */
  readonly owners: ReadonlyMap<string, string>;
}

export const EMPTY_TRANSFER_STATE: TransferState = { sessions: new Map(), owners: new Map() };

export type TransferAction =
  | { type: "add"; item: QueueItem }
  | { type: "active"; transferId: string }
  | { type: "progress"; transferId: string; transferred: number; total: number; bytesPerSec: number }
  | { type: "done"; transferId: string }
  | { type: "error"; transferId: string; message: string }
  | { type: "cancel"; transferId: string }
  | { type: "clearCompleted"; sessionId: string }
  /** Tags transfers already in the store with their folder transfer's group. */
  | { type: "group"; groupId: string; groupName: string; transferIds: readonly string[] }
  /** Drops one finished/failed/cancelled transfer (Retry replaces it with a new one). */
  | { type: "remove"; transferId: string };

export function isPending(status: TransferStatus): boolean {
  return status === "queued" || status === "active";
}

function isPrunable(status: TransferStatus): boolean {
  return status === "done" || status === "canceled";
}

/** Drops the oldest done/canceled items until the session is back under the cap. */
export function pruneSession(items: SessionTransfers, cap = MAX_ITEMS_PER_SESSION): SessionTransfers {
  if (items.size <= cap) return items;
  let excess = items.size - cap;
  const next = new Map<string, QueueItem>();
  for (const [id, item] of items) {
    if (excess > 0 && isPrunable(item.status)) {
      excess--;
      continue;
    }
    next.set(id, item);
  }
  return next;
}

function withSession(
  state: TransferState,
  sessionId: string,
  items: SessionTransfers,
  owners = state.owners,
): TransferState {
  const sessions = new Map(state.sessions);
  if (items.size === 0) sessions.delete(sessionId);
  else sessions.set(sessionId, items);
  return { sessions, owners };
}

/** Owners map without the ids that `before` had and `after` dropped. */
function dropOwners(owners: ReadonlyMap<string, string>, before: SessionTransfers, after: SessionTransfers) {
  if (before.size === after.size) return owners;
  const next = new Map(owners);
  for (const id of before.keys()) if (!after.has(id)) next.delete(id);
  return next;
}

function updateItem(
  state: TransferState,
  transferId: string,
  change: (item: QueueItem) => QueueItem,
  prune = false,
): TransferState {
  const sessionId = state.owners.get(transferId);
  if (sessionId === undefined) return state; // unknown id: bail out before copying anything
  const items = state.sessions.get(sessionId);
  const existing = items?.get(transferId);
  if (!items || !existing) return state;
  const updated = change(existing);
  if (updated === existing) return state;
  const copy = new Map(items).set(transferId, updated);
  if (!prune) return withSession(state, sessionId, copy);
  const pruned = pruneSession(copy);
  return withSession(state, sessionId, pruned, dropOwners(state.owners, copy, pruned));
}

export function transfersReducer(state: TransferState, action: TransferAction): TransferState {
  switch (action.type) {
    case "add": {
      const { item } = action;
      // Already known (e.g. main announced it with transfer:queued before our own upload() call resolved): keep its progress.
      if (state.owners.has(item.transferId)) return state;
      const items = state.sessions.get(item.sessionId) ?? new Map<string, QueueItem>();
      const copy = new Map(items).set(item.transferId, item);
      const pruned = pruneSession(copy);
      const owners = new Map(state.owners).set(item.transferId, item.sessionId);
      return withSession(state, item.sessionId, pruned, dropOwners(owners, copy, pruned));
    }
    case "active":
      return updateItem(state, action.transferId, (item) =>
        item.status === "queued" ? { ...item, status: "active" } : item,
      );
    case "progress":
      return updateItem(state, action.transferId, (item) => {
        // A late tick after done/error/cancel must not bring the item back to life.
        if (!isPending(item.status)) return item;
        if (
          item.status === "active" &&
          item.transferred === action.transferred &&
          item.total === action.total &&
          item.bytesPerSec === action.bytesPerSec
        )
          return item;
        return {
          ...item,
          status: "active",
          transferred: action.transferred,
          total: action.total,
          bytesPerSec: action.bytesPerSec,
        };
      });
    case "done":
      return updateItem(
        state,
        action.transferId,
        (item) =>
          item.status === "done"
            ? item
            : { ...item, status: "done", transferred: item.total > 0 ? item.total : item.transferred, bytesPerSec: 0 },
        true,
      );
    case "error":
      return updateItem(
        state,
        action.transferId,
        (item) => ({ ...item, status: "error", error: action.message, bytesPerSec: 0 }),
        true,
      );
    case "cancel":
      return updateItem(
        state,
        action.transferId,
        (item) => (isPending(item.status) ? { ...item, status: "canceled", bytesPerSec: 0 } : item),
        true,
      );
    case "clearCompleted": {
      const items = state.sessions.get(action.sessionId);
      if (!items) return state;
      const kept = new Map<string, QueueItem>();
      for (const [id, item] of items) if (item.status !== "done" && item.status !== "canceled") kept.set(id, item);
      if (kept.size === items.size) return state;
      return withSession(state, action.sessionId, kept, dropOwners(state.owners, items, kept));
    }
    case "group": {
      // One copy per touched session, however many files the folder had.
      const copies = new Map<string, Map<string, QueueItem>>();
      for (const id of action.transferIds) {
        const sessionId = state.owners.get(id);
        const item = sessionId === undefined ? undefined : state.sessions.get(sessionId)?.get(id);
        if (sessionId === undefined || !item || item.groupId === action.groupId) continue;
        let copy = copies.get(sessionId);
        if (!copy) {
          copy = new Map(state.sessions.get(sessionId));
          copies.set(sessionId, copy);
        }
        copy.set(id, { ...item, groupId: action.groupId, groupName: action.groupName });
      }
      if (copies.size === 0) return state;
      const sessions = new Map(state.sessions);
      for (const [sessionId, copy] of copies) sessions.set(sessionId, copy);
      return { sessions, owners: state.owners };
    }
    case "remove": {
      const sessionId = state.owners.get(action.transferId);
      if (sessionId === undefined) return state;
      const items = state.sessions.get(sessionId);
      const existing = items?.get(action.transferId);
      if (!items || !existing || isPending(existing.status)) return state;
      const kept = new Map(items);
      kept.delete(action.transferId);
      const owners = new Map(state.owners);
      owners.delete(action.transferId);
      return withSession(state, sessionId, kept, owners);
    }
  }
}

export interface QueueSummary {
  /** Queued plus running. */
  pending: number;
  done: number;
  failed: number;
  /** Bytes known so far across running and finished transfers of the current batch. */
  transferred: number;
  total: number;
  /** 0–1 over the batch (finished files count whole; running ones by their bytes). */
  fraction: number;
  bytesPerSec: number;
  /** Seconds left for the bytes still known to be outstanding, or null when it can't be told. */
  etaSeconds: number | null;
}

/**
 * Overall progress for the queue header. The "batch" is every transfer still
 * listed that is pending or done (Clear Completed starts a new one); failed
 * and cancelled ones don't count towards progress. Queued transfers don't know
 * their size yet, so the ETA covers the running ones and grows as more start.
 */
export function summarizeQueue(items: Iterable<TransferItem>): QueueSummary {
  let pending = 0;
  let done = 0;
  let failed = 0;
  let transferred = 0;
  let total = 0;
  let bytesPerSec = 0;
  let remaining = 0;
  let progressUnits = 0;
  for (const item of items) {
    if (item.status === "error") failed++;
    if (item.status === "done") {
      done++;
      progressUnits += 1;
      transferred += item.total || item.transferred;
      total += item.total || item.transferred;
    } else if (isPending(item.status)) {
      pending++;
      if (item.total > 0) {
        progressUnits += Math.min(1, item.transferred / item.total);
        transferred += item.transferred;
        total += item.total;
        remaining += Math.max(0, item.total - item.transferred);
      }
      bytesPerSec += item.bytesPerSec;
    }
  }
  const count = done + pending;
  const fraction = count === 0 ? 0 : Math.min(1, progressUnits / count);
  const etaSeconds = pending > 0 && bytesPerSec > 0 && remaining > 0 ? remaining / bytesPerSec : null;
  return { pending, done, failed, transferred, total, fraction, bytesPerSec, etaSeconds };
}

/** Number of queued or running transfers in a session's items. */
export function countPending(items: ReadonlyMap<string, TransferItem> | undefined): number {
  if (!items) return 0;
  let n = 0;
  for (const item of items.values()) if (isPending(item.status)) n++;
  return n;
}

/** POSIX dirname without trailing slashes ("/a/b/" → "/a", "/a" → "/"). */
export function parentDir(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  if (i <= 0) return "/";
  return trimmed.slice(0, i);
}

/** "/a/b/" → "/a/b" (root stays "/"), so listing paths compare regardless of a trailing slash. */
export function normalizeDir(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

/** The folder listing a finished transfer changed: an upload's remote folder or a download's local one. */
export function listingChangedBy(
  item: Pick<TransferItem, "direction" | "sessionId" | "localPath" | "remotePath">,
): { side: "remote"; sessionId: string; dir: string } | { side: "local"; dir: string } {
  return item.direction === "upload"
    ? { side: "remote", sessionId: item.sessionId, dir: parentDir(item.remotePath) }
    : { side: "local", dir: parentDir(item.localPath) };
}
