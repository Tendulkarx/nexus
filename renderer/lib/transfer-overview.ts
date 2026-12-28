/**
 * The app-wide Transfers view: every session's transfers grouped by server, so a transfer interrupted on one
 * session and retried on another stays in one place. Pure, tested.
 */
import { originAddress, originKey } from "@shared/transfer-origin";
import { needsAttention, summarizeQueue, type QueueItem, type QueueSummary } from "./transfer-store";
import { formatTransferSummary, summariseTransfers } from "./transfer-summary";

export interface TransferSection {
  key: string;
  name: string;
  /** "deploy@web-1", or empty when the server isn't known. */
  address: string;
  items: QueueItem[];
  summary: QueueSummary;
}

function rank({ pending, paused, conflicts, failed }: QueueSummary): number {
  if (pending > 0) return 0;
  return paused + conflicts + failed > 0 ? 1 : 2;
}

/** Servers with something running first, then those needing attention, then finished ones. */
export function transferSections(items: readonly QueueItem[]): TransferSection[] {
  const sections = new Map<string, Omit<TransferSection, "summary">>();
  for (const item of items) {
    const { origin } = item;
    const key = origin ? originKey(origin) : `session:${item.sessionId}`;
    let section = sections.get(key);
    if (!section) {
      section = {
        key,
        name: origin?.name ?? "Unknown server",
        address: origin ? originAddress(origin) : "",
        items: [],
      };
      sections.set(key, section);
    }
    section.items.push(item);
  }
  return [...sections.values()]
    .map((section) => ({ ...section, summary: summarizeQueue(section.items) }))
    .sort((a, b) => rank(a.summary) - rank(b.summary));
}

/** Status bar text: "2 transfers · 45% · 3 need attention", or "" when there's nothing to say. */
export function transferStatusText(items: readonly QueueItem[]): string {
  const moving = formatTransferSummary(summariseTransfers(items));
  const n = items.filter((item) => needsAttention(item.status)).length;
  if (n === 0) return moving ?? "";
  if (moving) return `${moving} · ${n} need${n === 1 ? "s" : ""} attention`;
  return `${n} transfer${n === 1 ? " needs" : "s need"} attention`;
}
