/**
 * The session's transfer queue. Reads the transfer store itself
 * (useSessionTransfers), so progress ticks re-render this panel, and within
 * it only the rows whose item changed (rows are memoised and the store keeps
 * unchanged items' identity). The header shows overall progress, speed and
 * time left; a folder transfer is one row (expandable to its files); failed
 * and cancelled items can be retried and their full error read.
 *
 * Reveal in Finder isn't offered: the preload exposes no shell bridge
 * (showItemInFolder) to the renderer.
 */
import * as React from "react";
import { Button, Text, ScrollArea, toast } from "@renderer/lib/ui";
import {
  XIcon,
  ArrowUpIcon,
  ArrowDownIcon,
  CheckCircle2Icon,
  AlertCircleIcon,
  Loader2Icon,
  ClockIcon,
  BanIcon,
  RotateCwIcon,
  ChevronRightIcon,
  FolderIcon,
} from "lucide-react";
import type { TransferStatus } from "@shared/ipc-contract";
import { friendlyFsError } from "@shared/error-message";
import { cn } from "@renderer/lib/cn";
import { cancelTransfer, clearCompleted, retryTransfer, useSessionTransfers } from "@renderer/lib/use-transfers";
import { isPending, summarizeQueue, type QueueItem } from "@renderer/lib/transfer-store";
import { formatBytes, formatDuration, formatSpeed } from "@renderer/workspace/files/file-format";
import { buildQueueRows, hasClearable } from "./queue-rows";

interface TransferQueuePanelProps {
  sessionId: string;
  onClose: () => void;
}

const STATUS_ICONS: Record<TransferStatus, React.ReactNode> = {
  queued: <ClockIcon className="size-4 text-tertiary" aria-label="Waiting" />,
  active: <Loader2Icon className="size-4 text-accent animate-spin" aria-label="Transferring" />,
  done: <CheckCircle2Icon className="size-4 text-support-green" aria-label="Done" />,
  error: <AlertCircleIcon className="size-4 text-support-red" aria-label="Failed" />,
  canceled: <BanIcon className="size-4 text-tertiary" aria-label="Cancelled" />,
};

function cancelAll(items: readonly QueueItem[]) {
  for (const item of items) if (isPending(item.status)) void cancelTransfer(item.transferId).catch(() => {});
}

async function retryAll(items: readonly QueueItem[]) {
  const failures: string[] = [];
  for (const item of items) {
    try {
      await retryTransfer(item);
    } catch (err) {
      failures.push(`${item.name}: ${friendlyFsError(err).title}`);
    }
  }
  if (failures.length > 0) {
    toast.error(items.length === 1 ? "Couldn't retry the transfer" : `Couldn't retry ${failures.length} transfers`, {
      description: failures.slice(0, 5).join("\n"),
    });
  }
}

function ProgressBar({ fraction, className }: { fraction: number; className?: string }) {
  return (
    <div
      className={cn("h-1 rounded-pill bg-control overflow-hidden", className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fraction * 100)}
    >
      <div
        className="h-full bg-accent rounded-pill transition-all duration-300"
        style={{ width: `${Math.min(1, fraction) * 100}%` }}
      />
    </div>
  );
}

function DirectionIcon({ direction }: { direction: QueueItem["direction"] }) {
  return direction === "upload" ? (
    <ArrowUpIcon className="size-3.5 text-support-green" aria-label="Upload" />
  ) : (
    <ArrowDownIcon className="size-3.5 text-support-blue" aria-label="Download" />
  );
}

/** Retry / Cancel for one transfer. */
function ItemActions({ item }: { item: QueueItem }) {
  if (isPending(item.status)) {
    return (
      <Button
        variant="transparent"
        size="small"
        iconOnly
        onClick={() => void cancelTransfer(item.transferId).catch(() => {})}
        aria-label={`Cancel ${item.name}`}
        title="Cancel"
      >
        <XIcon className="size-3.5 text-secondary" />
      </Button>
    );
  }
  if (item.status === "error" || item.status === "canceled") {
    return (
      <Button
        variant="transparent"
        size="small"
        iconOnly
        onClick={() => void retryAll([item])}
        aria-label={`Retry ${item.name}`}
        title="Retry"
      >
        <RotateCwIcon className="size-3.5 text-secondary" />
      </Button>
    );
  }
  return null;
}

const TransferRow = React.memo(function TransferRow({
  transfer,
  nested = false,
}: {
  transfer: QueueItem;
  nested?: boolean;
}) {
  const [showError, setShowError] = React.useState(false);
  const progress = transfer.total > 0 ? Math.min(1, transfer.transferred / transfer.total) : 0;
  const target = transfer.direction === "upload" ? transfer.remotePath : transfer.localPath;
  const error = transfer.status === "error" && transfer.error ? friendlyFsError(transfer.error).title : null;

  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 py-2 border-b border-separator last:border-b-0",
        nested ? "pl-8 pr-3" : "px-3",
      )}
    >
      <div className="flex items-center gap-2">
        <div className="shrink-0">
          <DirectionIcon direction={transfer.direction} />
        </div>
        <Text variant="small" truncate className="flex-1 min-w-0" title={target}>
          {transfer.name}
        </Text>
        {transfer.status === "queued" && (
          <Text variant="small" color="tertiary" className="shrink-0">
            Waiting
          </Text>
        )}
        {transfer.status === "done" && transfer.total > 0 && (
          <Text variant="small" color="tertiary" className="shrink-0 tabular-nums">
            {formatBytes(transfer.total)}
          </Text>
        )}
        <div className="shrink-0">{STATUS_ICONS[transfer.status]}</div>
        <ItemActions item={transfer} />
      </div>

      {transfer.status === "active" && (
        <>
          <ProgressBar fraction={progress} />
          <div className="flex items-center justify-between">
            <Text variant="small" color="tertiary" className="tabular-nums">
              {formatBytes(transfer.transferred)} of {transfer.total > 0 ? formatBytes(transfer.total) : "…"}
            </Text>
            <Text variant="small" color="tertiary" className="tabular-nums">
              {formatSpeed(transfer.bytesPerSec)}
              {transfer.bytesPerSec > 0 && transfer.total > transfer.transferred
                ? ` · ${formatDuration((transfer.total - transfer.transferred) / transfer.bytesPerSec)} left`
                : ""}
            </Text>
          </div>
        </>
      )}

      {error && (
        <button
          type="button"
          onClick={() => setShowError((v) => !v)}
          aria-expanded={showError}
          title={transfer.error}
          className="text-left rounded-[4px] focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Text
            variant="small"
            color="tertiary"
            truncate={!showError}
            className={cn("block", showError && "whitespace-pre-wrap break-words select-text")}
          >
            {showError && transfer.error !== error ? `${error}\n${transfer.error}` : error}
          </Text>
        </button>
      )}
    </div>
  );
});

const GroupRow = React.memo(function GroupRow({
  name,
  items,
  status,
}: {
  name: string;
  items: QueueItem[];
  status: TransferStatus;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const summary = summarizeQueue(items);
  const failed = items.filter((i) => i.status === "error" || i.status === "canceled");
  const direction = items[0]?.direction ?? "upload";

  return (
    <div className="border-b border-separator last:border-b-0">
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? `Hide files in ${name}` : `Show files in ${name}`}
            className="shrink-0 rounded-[4px] focus-visible:outline-2 focus-visible:outline-accent"
          >
            <ChevronRightIcon className={cn("size-3.5 text-tertiary transition-transform", expanded && "rotate-90")} />
          </button>
          <DirectionIcon direction={direction} />
          <FolderIcon className="size-3.5 text-support-yellow shrink-0" aria-hidden="true" />
          <Text variant="small" truncate className="flex-1 min-w-0">
            {name}
          </Text>
          <Text variant="small" color="tertiary" className="shrink-0 tabular-nums">
            {summary.done} of {items.length} files
            {summary.failed > 0 && `, ${summary.failed} failed`}
          </Text>
          <div className="shrink-0">{STATUS_ICONS[status]}</div>
          {summary.pending > 0 ? (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => cancelAll(items)}
              aria-label={`Cancel the rest of ${name}`}
              title="Cancel remaining files"
            >
              <XIcon className="size-3.5 text-secondary" />
            </Button>
          ) : failed.length > 0 ? (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => void retryAll(failed)}
              aria-label={`Retry the failed files in ${name}`}
              title="Retry failed files"
            >
              <RotateCwIcon className="size-3.5 text-secondary" />
            </Button>
          ) : null}
        </div>
        {summary.pending > 0 && (
          <>
            <ProgressBar fraction={summary.fraction} />
            <Text variant="small" color="tertiary" className="tabular-nums">
              {formatSpeed(summary.bytesPerSec)}
              {summary.etaSeconds !== null && ` · about ${formatDuration(summary.etaSeconds)} left`}
            </Text>
          </>
        )}
      </div>
      {expanded && (
        <div className="border-t border-separator">
          {items.map((item) => (
            <TransferRow key={item.transferId} transfer={item} nested />
          ))}
        </div>
      )}
    </div>
  );
});

export function TransferQueuePanel({ sessionId, onClose }: TransferQueuePanelProps) {
  const transfers = useSessionTransfers(sessionId);
  const rows = React.useMemo(() => buildQueueRows(transfers), [transfers]);
  const summary = React.useMemo(() => summarizeQueue(transfers), [transfers]);
  const clearable = React.useMemo(() => hasClearable(transfers), [transfers]);

  return (
    <section aria-label="Transfers" className="border-t border-separator bg-popover shrink-0 max-h-72 flex flex-col">
      <div className="flex flex-col gap-1.5 px-3 py-2 border-b border-separator shrink-0">
        <div className="flex items-center gap-2">
          <Text variant="small-strong" className="flex-1 min-w-0 truncate">
            Transfers
            {summary.pending > 0 ? (
              <span className="ml-1.5 text-tertiary font-normal tabular-nums">
                {summary.pending} left · {formatSpeed(summary.bytesPerSec)}
                {summary.etaSeconds !== null && ` · about ${formatDuration(summary.etaSeconds)}`}
              </span>
            ) : summary.failed > 0 ? (
              <span className="ml-1.5 text-support-red font-normal">{summary.failed} failed</span>
            ) : null}
          </Text>
          {clearable && (
            <Button variant="transparent" size="small" onClick={() => clearCompleted(sessionId)}>
              Clear Completed
            </Button>
          )}
          <Button variant="transparent" size="small" iconOnly onClick={onClose} aria-label="Close transfers">
            <XIcon className="size-3.5 text-secondary" />
          </Button>
        </div>
        {summary.pending > 0 && (
          <div className="flex items-center gap-2">
            <ProgressBar fraction={summary.fraction} className="flex-1" />
            <Text variant="small" color="tertiary" className="shrink-0 tabular-nums">
              {formatBytes(summary.transferred)} of {formatBytes(summary.total)}
            </Text>
          </div>
        )}
      </div>

      <ScrollArea className="flex-1 min-h-0" scrollbars="vertical">
        {rows.length === 0 ? (
          <div className="flex items-center justify-center h-16">
            <Text variant="small" color="tertiary">
              No transfers
            </Text>
          </div>
        ) : (
          rows.map((row) =>
            row.kind === "item" ? (
              <TransferRow key={row.key} transfer={row.item} />
            ) : (
              <GroupRow key={row.key} name={row.name} items={row.items} status={row.status} />
            ),
          )
        )}
      </ScrollArea>
    </section>
  );
}
