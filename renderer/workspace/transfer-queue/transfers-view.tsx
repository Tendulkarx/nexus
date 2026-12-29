/**
 * The Transfers tab: every session's uploads and downloads in one place,
 * grouped by server, with overall progress and retry for whatever stopped,
 * including transfers left over from the last run. Opened from the status
 * bar, the Tools sidebar or the command palette.
 */
import * as React from "react";
import { Button, Text } from "@renderer/lib/ui";
import { retryTransfers } from "@renderer/lib/transfer-recovery";
import { summarizeQueue } from "@renderer/lib/transfer-store";
import { transferSections, type TransferSection } from "@renderer/lib/transfer-overview";
import { cancelTransfer, clearCompleted, useAllTransfers } from "@renderer/lib/use-transfers";
import { formatBytes, formatDuration, formatSpeed } from "@renderer/workspace/files/file-format";
import { EmptyResults, ToolLayout } from "@renderer/tools/tool-layout";
import { buildQueueRows, hasClearable } from "./queue-rows";
import { ProgressBar, TransferRows, attentionText } from "./transfer-rows";
import { ScheduledTransfers } from "./scheduled-transfers";

const Section = React.memo(function Section({ section }: { section: TransferSection }) {
  const { name, address, items, summary } = section;
  const rows = React.useMemo(() => buildQueueRows(items), [items]);
  const attention = attentionText(summary);
  return (
    <section aria-label={`Transfers for ${name}`} className="border-b border-separator">
      <div className="flex flex-col gap-1.5 px-3 py-2 bg-control-subtle">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold text-primary truncate">{name}</h2>
          <span className="flex-1 min-w-0 truncate text-xs text-secondary">{address}</span>
          <Text variant="small" color="secondary" className="shrink-0 tabular-nums">
            {[summary.pending > 0 && `${summary.pending} left`, attention].filter(Boolean).join(", ")}
          </Text>
        </div>
        {summary.pending > 0 && <ProgressBar fraction={summary.fraction} />}
      </div>
      <TransferRows rows={rows} />
    </section>
  );
});

export function TransfersView() {
  const items = useAllTransfers();
  const sections = React.useMemo(() => transferSections(items), [items]);
  const summary = React.useMemo(() => summarizeQueue(items), [items]);
  const stopped = items.filter((i) => i.status === "paused" || i.status === "error");
  const attention = attentionText(summary);

  function cancelAll() {
    for (const item of items) {
      if (item.status === "queued" || item.status === "active") void cancelTransfer(item.transferId).catch(() => {});
    }
  }

  return (
    <ToolLayout
      title="Transfers"
      description="Uploads and downloads from every session. Unfinished ones are kept when Nexus quits; retrying copies the file again from the beginning."
      form={
        <>
          <Button
            size="small"
            variant="filled"
            disabled={stopped.length === 0}
            onClick={() => void retryTransfers(stopped)}
          >
            Retry Unfinished
          </Button>
          <Button size="small" variant="filled" disabled={summary.pending === 0} onClick={cancelAll}>
            Cancel All
          </Button>
          <Button size="small" variant="filled" disabled={!hasClearable(items)} onClick={() => clearCompleted()}>
            Clear Completed
          </Button>
        </>
      }
      progress={summary.pending > 0 ? summary.fraction : undefined}
      status={
        summary.pending > 0 ? (
          <span className="tabular-nums">
            {summary.pending} left · {formatBytes(summary.transferred)} of {formatBytes(summary.total)} ·{" "}
            {formatSpeed(summary.bytesPerSec)}
            {summary.etaSeconds !== null && ` · about ${formatDuration(summary.etaSeconds)} left`}
            {attention && ` · ${attention}`}
          </span>
        ) : (
          attention || undefined
        )
      }
    >
      <ScheduledTransfers />
      {sections.length === 0 ? (
        <EmptyResults>No transfers yet. Uploads and downloads from any session show up here.</EmptyResults>
      ) : (
        // The last rows can be scrolled clear of a notification.
        <div className="toast-scroll-room">
          {sections.map((section) => (
            <Section key={section.key} section={section} />
          ))}
        </div>
      )}
    </ToolLayout>
  );
}
