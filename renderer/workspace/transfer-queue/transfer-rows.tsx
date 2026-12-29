/**
 * Rows of the transfer queue, for the session's panel and the app-wide
 * Transfers tab. A folder transfer is one row, expandable to its files.
 * Stopped transfers say why and offer Retry; one that found a changed file
 * shows both versions and waits for Replace or Keep Both.
 */
import * as React from "react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BanIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  ClockIcon,
  FolderIcon,
  FolderSearchIcon,
  Loader2Icon,
  PauseCircleIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { Button, Text, toast } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { errorMessage, friendlyFsError } from "@shared/error-message";
import type { TransferFileStamp, TransferRetryConflict, TransferStatus } from "@shared/ipc-contract";
import { cancelTransfer, dismissTransfers } from "@renderer/lib/use-transfers";
import { canReveal, retryTransfers, revealDestination } from "@renderer/lib/transfer-recovery";
import { isPending, summarizeQueue, type QueueItem, type QueueSummary } from "@renderer/lib/transfer-store";
import { formatBytes, formatDuration, formatModified, formatSpeed } from "@renderer/workspace/files/file-format";
import type { QueueRow } from "./queue-rows";
import { destinationFolder, folderName, groupDestination } from "./transfer-destination";

const STATUS_ICONS: Record<TransferStatus, React.ReactNode> = {
  queued: <ClockIcon className="size-4 text-tertiary" aria-label="Waiting" />,
  active: <Loader2Icon className="size-4 text-accent animate-spin" aria-label="Transferring" />,
  done: <CheckCircle2Icon className="size-4 text-support-green" aria-label="Done" />,
  paused: <PauseCircleIcon className="size-4 text-support-yellow" aria-label="Paused" />,
  conflict: <AlertTriangleIcon className="size-4 text-support-yellow" aria-label="Needs a decision" />,
  error: <AlertCircleIcon className="size-4 text-support-red" aria-label="Failed" />,
  canceled: <BanIcon className="size-4 text-tertiary" aria-label="Cancelled" />,
};

function cancelAll(items: readonly QueueItem[]) {
  for (const item of items) if (isPending(item.status)) void cancelTransfer(item.transferId).catch(() => {});
}

function removeAll(items: readonly QueueItem[]) {
  void dismissTransfers(items.map((item) => item.transferId)).catch((err: unknown) =>
    toast.error("Couldn't remove the transfer", { description: errorMessage(err) }),
  );
}

/** "2 paused, 1 needs a decision", or "" when nothing is waiting for the user. */
export function attentionText({ failed, paused, conflicts }: QueueSummary): string {
  return [
    conflicts > 0 && `${conflicts} need${conflicts === 1 ? "s" : ""} a decision`,
    paused > 0 && `${paused} paused`,
    failed > 0 && `${failed} failed`,
  ]
    .filter(Boolean)
    .join(", ");
}

export function ProgressBar({ fraction, className }: { fraction: number; className?: string }) {
  return (
    <div
      className={cn("h-1 rounded-pill bg-control overflow-hidden", className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fraction * 100)}
    >
      <div
        className="h-full bg-accent-fill rounded-pill transition-all duration-300"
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

function Destination({ folder }: { folder: string }) {
  return (
    <Text variant="small" color="tertiary" truncate className="max-w-[40%] shrink-0" title={folder}>
      to {folderName(folder)}
    </Text>
  );
}

function IconAction({
  label,
  title,
  icon,
  onClick,
}: {
  label: string;
  title: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button variant="transparent" size="small" iconOnly onClick={onClick} aria-label={label} title={title}>
      {icon}
    </Button>
  );
}

/** Cancel while it's pending; afterwards Show, Retry and Remove as they apply. */
function ItemActions({ item }: { item: QueueItem }) {
  if (isPending(item.status)) {
    return (
      <IconAction
        label={`Cancel ${item.name}`}
        title="Cancel"
        icon={<XIcon className="size-3.5 text-secondary" />}
        onClick={() => cancelAll([item])}
      />
    );
  }
  return (
    <>
      {canReveal(item) && (
        <IconAction
          label={`Show ${item.name}`}
          title={item.direction === "download" ? "Show in Finder" : "Show folder on the server"}
          icon={<FolderSearchIcon className="size-3.5 text-secondary" />}
          onClick={() => void revealDestination(item)}
        />
      )}
      {item.status !== "done" && (
        <>
          {item.status !== "conflict" && (
            <IconAction
              label={`Retry ${item.name}`}
              title="Retry from the beginning"
              icon={<RotateCwIcon className="size-3.5 text-secondary" />}
              onClick={() => void retryTransfers([item])}
            />
          )}
          <IconAction
            label={`Remove ${item.name} from the list`}
            title="Remove from the list"
            icon={<XIcon className="size-3.5 text-secondary" />}
            onClick={() => removeAll([item])}
          />
        </>
      )}
    </>
  );
}

function describeStamp(stamp: TransferFileStamp | null): string {
  if (!stamp) return "unknown";
  if (stamp.isDir) return "a folder";
  return stamp.mtime > 0 ? `${formatBytes(stamp.size)}, ${formatModified(stamp.mtime)}` : formatBytes(stamp.size);
}

/** What a retry found, and the ways on. Nothing is replaced until one is chosen. */
function ConflictDetails({ item, conflict }: { item: QueueItem; conflict: TransferRetryConflict }) {
  const sourceOnly = conflict.reason === "source-changed";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <div className="flex-1 min-w-48 text-[11px] leading-4 text-secondary select-text">
        <p className="text-primary">{item.error}</p>
        {!sourceOnly && <p>At the destination: {describeStamp(conflict.destination)}</p>}
        <p>
          {sourceOnly ? "Source now" : "Would be replaced with"}: {describeStamp(conflict.source)}
        </p>
      </div>
      <div className="flex items-center gap-1.5">
        {!conflict.destination?.isDir && (
          <Button size="small" variant="filled" onClick={() => void retryTransfers([item], "replace")}>
            {sourceOnly ? "Copy New Version" : "Replace"}
          </Button>
        )}
        {!sourceOnly && (
          <Button size="small" variant="filled" onClick={() => void retryTransfers([item], "keepBoth")}>
            Keep Both
          </Button>
        )}
      </div>
    </div>
  );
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
  const partialNeedsReview = transfer.error?.startsWith("Partial needs review (") ?? false;
  const error =
    (transfer.status === "error" || transfer.status === "paused") && transfer.error
      ? partialNeedsReview
        ? transfer.error
        : friendlyFsError(transfer.error).title
      : null;

  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 py-2 short-transfers:py-0 border-b border-separator last:border-b-0",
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
        {!nested && <Destination folder={destinationFolder(transfer)} />}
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

      {transfer.status === "conflict" && transfer.conflict && (
        <ConflictDetails item={transfer} conflict={transfer.conflict} />
      )}

      {error && partialNeedsReview ? (
        <Text variant="small" color="tertiary" className="block whitespace-pre-wrap break-words select-text">
          {error}
        </Text>
      ) : error ? (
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
      ) : null}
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
  const conflicts = items.filter((i) => i.status === "conflict");
  const stopped = items.filter((i) => i.status === "error" || i.status === "paused" || i.status === "canceled");
  const attention = attentionText(summary);
  const destination = groupDestination(name, items);
  const direction = items[0]?.direction ?? "upload";

  return (
    <div className="border-b border-separator last:border-b-0">
      <div className="flex flex-col gap-1.5 px-3 py-2 short-transfers:py-0">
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
          {destination && <Destination folder={destination} />}
          <Text variant="small" color="tertiary" className="shrink-0 tabular-nums">
            {summary.done} of {items.length} files
            {attention && `, ${attention}`}
          </Text>
          <div className="shrink-0">{STATUS_ICONS[status]}</div>
          {stopped.length > 0 && (
            <IconAction
              label={`Retry the unfinished files in ${name}`}
              title="Retry unfinished files from the beginning"
              icon={<RotateCwIcon className="size-3.5 text-secondary" />}
              onClick={() => void retryTransfers(stopped)}
            />
          )}
          {summary.pending > 0 ? (
            <IconAction
              label={`Cancel the rest of ${name}`}
              title="Cancel remaining files"
              icon={<XIcon className="size-3.5 text-secondary" />}
              onClick={() => cancelAll(items)}
            />
          ) : (
            conflicts.length + stopped.length > 0 && (
              <IconAction
                label={`Remove the unfinished files in ${name} from the list`}
                title="Remove unfinished files from the list"
                icon={<XIcon className="size-3.5 text-secondary" />}
                onClick={() => removeAll([...conflicts, ...stopped])}
              />
            )
          )}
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
        {conflicts.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Text variant="small" color="secondary" className="flex-1 min-w-48">
              {conflicts.length === 1 ? "1 file needs" : `${conflicts.length} files need`} a decision. Open the folder
              to see each.
            </Text>
            <Button size="small" variant="filled" onClick={() => void retryTransfers(conflicts, "replace")}>
              Replace All
            </Button>
            <Button size="small" variant="filled" onClick={() => void retryTransfers(conflicts, "keepBoth")}>
              Keep Both for All
            </Button>
          </div>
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

export function TransferRows({ rows }: { rows: readonly QueueRow[] }) {
  return rows.map((row) =>
    row.kind === "item" ? (
      <TransferRow key={row.key} transfer={row.item} />
    ) : (
      <GroupRow key={row.key} name={row.name} items={row.items} status={row.status} />
    ),
  );
}
