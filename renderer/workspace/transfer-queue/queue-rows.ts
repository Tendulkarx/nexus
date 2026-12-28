/**
 * What the transfer queue lists: single transfers, and folder transfers
 * folded into one row per groupId. Running rows first, then waiting ones,
 * then finished ones newest first. Pure, so it's unit tested.
 */
import type { TransferStatus } from "@shared/ipc-contract";
import type { QueueItem } from "@renderer/lib/transfer-store";

export type QueueRow =
  | { kind: "item"; key: string; item: QueueItem }
  | { kind: "group"; key: string; groupId: string; name: string; items: QueueItem[]; status: TransferStatus };

/** One status for a whole folder: running if any file runs, waiting if any waits, then whatever needs attention most. */
export function groupStatus(items: readonly QueueItem[]): TransferStatus {
  if (items.some((i) => i.status === "active")) return "active";
  if (items.some((i) => i.status === "queued")) return "queued";
  if (items.some((i) => i.status === "conflict")) return "conflict";
  if (items.some((i) => i.status === "error")) return "error";
  if (items.some((i) => i.status === "paused")) return "paused";
  if (items.some((i) => i.status === "done")) return "done";
  return "canceled";
}

function rank(status: TransferStatus): number {
  return status === "active" ? 0 : status === "queued" ? 1 : 2;
}

export function buildQueueRows(items: readonly QueueItem[]): QueueRow[] {
  const rows: QueueRow[] = [];
  const groups = new Map<string, Extract<QueueRow, { kind: "group" }>>();
  for (const item of items) {
    if (!item.groupId) {
      rows.push({ kind: "item", key: item.transferId, item });
      continue;
    }
    let group = groups.get(item.groupId);
    if (!group) {
      group = {
        kind: "group",
        key: `group:${item.groupId}`,
        groupId: item.groupId,
        name: item.groupName ?? item.name,
        items: [],
        status: "queued",
      };
      groups.set(item.groupId, group);
      rows.push(group);
    }
    group.items.push(item);
  }
  for (const group of groups.values()) group.status = groupStatus(group.items);

  const indexed = rows.map((row, index) => ({ row, index }));
  const statusOf = (row: QueueRow) => (row.kind === "item" ? row.item.status : row.status);
  indexed.sort((a, b) => {
    const ra = rank(statusOf(a.row));
    const rb = rank(statusOf(b.row));
    if (ra !== rb) return ra - rb;
    // Pending rows keep the order they were added; finished rows show newest first.
    return ra < 2 ? a.index - b.index : b.index - a.index;
  });
  return indexed.map((x) => x.row);
}

/** Whether a row has anything Clear Completed would remove. */
export function hasClearable(items: readonly QueueItem[]): boolean {
  return items.some((i) => i.status === "done" || i.status === "canceled");
}
