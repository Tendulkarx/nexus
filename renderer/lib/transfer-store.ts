/**
 * Pure transfer-queue state, keyed per session. Kept free of IPC and React so
 * it's unit-tested; lib/use-transfers.ts wraps it in a module store, wires the
 * transfer:* events to it and exposes selector hooks.
 *
 * Every action returns the same state object when it changes nothing
 * (unknown transfer ids, a repeated progress tick), so subscribers bail out
 * without re-rendering. Only the touched session's map is copied.
 */
import type { TransferErrorEvent, TransferItem, TransferStatus } from "@shared/ipc-contract";

/** Finished items kept per session; older done/canceled ones are dropped first, errors are never pruned. */
export const MAX_ITEMS_PER_SESSION = 200;

export type QueueItem = TransferItem;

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
  /** Transfers main already knew about when this window opened. */
  | { type: "addMany"; items: readonly QueueItem[] }
  /** Main's new account of a transfer (queued again); replaces the old one, maybe under another session. */
  | { type: "update"; item: QueueItem }
  | { type: "active"; transferId: string }
  | { type: "progress"; transferId: string; transferred: number; total: number; bytesPerSec: number }
  | { type: "done"; transferId: string }
  | ({ type: "error" } & TransferErrorEvent)
  | { type: "cancel"; transferId: string }
  | { type: "clearCompleted"; sessionId: string }
  /** Drops transfers main has forgotten. */
  | { type: "remove"; transferIds: readonly string[] }
  /** A reconnect in place gave the session a new id: its transfers stay with its tab. */
  | { type: "moveSession"; from: string; to: string };

export function isPending(status: TransferStatus): boolean {
  return status === "queued" || status === "active";
}

/** Stopped, unfinished, and waiting for the user to retry or remove it. */
export function needsAttention(status: TransferStatus): boolean {
  return status === "paused" || status === "conflict" || status === "error";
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

function without(state: TransferState, transferIds: readonly string[]): TransferState {
  if (transferIds.length === 0) return state;
  const sessions = new Map(state.sessions);
  const owners = new Map(state.owners);
  const copies = new Map<string, Map<string, QueueItem>>();
  for (const id of transferIds) {
    const sessionId = owners.get(id);
    if (sessionId === undefined) continue;
    let copy = copies.get(sessionId);
    if (!copy) {
      copy = new Map(state.sessions.get(sessionId));
      copies.set(sessionId, copy);
    }
    copy.delete(id);
    owners.delete(id);
  }
  for (const [sessionId, copy] of copies) {
    if (copy.size === 0) sessions.delete(sessionId);
    else sessions.set(sessionId, copy);
  }
  return { sessions, owners };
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
    case "addMany": {
      const fresh = action.items.filter((item) => !state.owners.has(item.transferId));
      if (fresh.length === 0) return state;
      // One copy per session, however many there are. Main lists oldest first, so what it lists goes in its order,
      // ahead of any that were queued while the list was on its way.
      const sessions = new Map(state.sessions);
      const owners = new Map(state.owners);
      const copies = new Map<string, Map<string, QueueItem>>();
      for (const item of fresh) {
        let copy = copies.get(item.sessionId);
        if (!copy) {
          copy = new Map();
          copies.set(item.sessionId, copy);
          sessions.set(item.sessionId, copy);
        }
        owners.set(item.transferId, item.sessionId);
      }
      for (const item of action.items) {
        // A known one keeps its state, and the session it has moved to.
        const sessionId = owners.get(item.transferId)!;
        const known = state.sessions.get(sessionId)?.get(item.transferId);
        copies.get(sessionId)?.set(item.transferId, known ?? item);
      }
      for (const [sessionId, copy] of copies) {
        for (const [id, item] of state.sessions.get(sessionId) ?? []) if (!copy.has(id)) copy.set(id, item);
      }
      return { sessions, owners };
    }
    case "update": {
      const { item } = action;
      const previous = state.owners.get(item.transferId);
      const cleared = previous === undefined || previous === item.sessionId ? state : without(state, [item.transferId]);
      const items = new Map(cleared.sessions.get(item.sessionId)).set(item.transferId, item);
      return withSession(cleared, item.sessionId, items, new Map(cleared.owners).set(item.transferId, item.sessionId));
    }
    case "moveSession": {
      const items = state.sessions.get(action.from);
      if (!items || action.from === action.to) return state;
      const sessions = new Map(state.sessions);
      const owners = new Map(state.owners);
      const merged = new Map(state.sessions.get(action.to));
      for (const [id, item] of items) {
        merged.set(id, { ...item, sessionId: action.to });
        owners.set(id, action.to);
      }
      sessions.delete(action.from);
      sessions.set(action.to, merged);
      return { sessions, owners };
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
        (item) => ({
          ...item,
          status: action.status ?? "error",
          error: action.message,
          conflict: action.conflict,
          bytesPerSec: 0,
        }),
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
    case "remove":
      return without(
        state,
        action.transferIds.filter((id) => {
          const item = state.sessions.get(state.owners.get(id) ?? "")?.get(id);
          return item !== undefined && !isPending(item.status);
        }),
      );
  }
}

export interface QueueSummary {
  /** Queued plus running. */
  pending: number;
  done: number;
  failed: number;
  /** Interrupted; never counted as done or as progress. */
  paused: number;
  /** Waiting for a Replace / Keep Both decision. */
  conflicts: number;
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
  let paused = 0;
  let conflicts = 0;
  let transferred = 0;
  let total = 0;
  let bytesPerSec = 0;
  let remaining = 0;
  let progressUnits = 0;
  for (const item of items) {
    if (item.status === "error") failed++;
    if (item.status === "paused") paused++;
    if (item.status === "conflict") conflicts++;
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
  return { pending, done, failed, paused, conflicts, transferred, total, fraction, bytesPerSec, etaSeconds };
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
