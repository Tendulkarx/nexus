/**
 * The status bar's transfer item ("2 transfers · 45%"): queued and running
 * transfers across sessions, with overall progress by bytes. Pure, so it is
 * unit tested (transfer-summary.test.ts).
 */
import type { TransferItem } from "@shared/ipc-contract";
import { isPending } from "./transfer-store";

export interface TransferSummary {
  /** Queued plus running transfers. */
  count: number;
  /** Bytes moved so far across them. */
  transferred: number;
  /** Their total size, counting only transfers whose size is known. */
  total: number;
}

export const NO_TRANSFERS: TransferSummary = { count: 0, transferred: 0, total: 0 };

export function summariseTransfers(
  items: Iterable<Pick<TransferItem, "status" | "transferred" | "total">>,
): TransferSummary {
  let count = 0;
  let transferred = 0;
  let total = 0;
  for (const item of items) {
    if (!isPending(item.status)) continue;
    count++;
    if (item.total > 0) {
      total += item.total;
      transferred += Math.min(item.transferred, item.total);
    }
  }
  return count === 0 ? NO_TRANSFERS : { count, transferred, total };
}

export function addSummaries(summaries: Iterable<TransferSummary>): TransferSummary {
  let count = 0;
  let transferred = 0;
  let total = 0;
  for (const s of summaries) {
    count += s.count;
    transferred += s.transferred;
    total += s.total;
  }
  return count === 0 ? NO_TRANSFERS : { count, transferred, total };
}

/** Whole percent done, or null while no size is known. */
export function transferPercent(s: TransferSummary): number | null {
  if (s.total <= 0) return null;
  return Math.min(100, Math.floor((s.transferred / s.total) * 100));
}

/** "1 transfer · 45%", "2 transfers" (sizes unknown), or null when nothing is moving. */
export function formatTransferSummary(s: TransferSummary): string | null {
  if (s.count === 0) return null;
  const label = `${s.count} transfer${s.count === 1 ? "" : "s"}`;
  const percent = transferPercent(s);
  return percent === null ? label : `${label} · ${percent}%`;
}
