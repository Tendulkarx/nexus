/**
 * The session's transfer queue. Reads the transfer store itself
 * (useSessionTransfers), so progress ticks re-render this panel, and within
 * it only the rows whose item changed. The rows are transfer-rows.tsx, shared
 * with the app-wide Transfers tab (transfers-view.tsx). Renders its resize
 * handle and the panel as two items of whatever column it's placed in.
 */
import * as React from "react";
import { Button, ResizeHandle, Text, ScrollArea } from "@renderer/lib/ui";
import { ArrowDownUpIcon, ChevronDownIcon } from "lucide-react";
import { resetPanelSize, setPanelSize, usePanelHeight, usePanelSize } from "@renderer/lib/panel-sizes";
import { clearCompleted, useSessionTransfers } from "@renderer/lib/use-transfers";
import { summarizeQueue } from "@renderer/lib/transfer-store";
import { formatBytes, formatDuration, formatSpeed } from "@renderer/workspace/files/file-format";
import { buildQueueRows, hasClearable } from "./queue-rows";
import { ProgressBar, TransferRows, attentionText } from "./transfer-rows";

interface TransferQueuePanelProps {
  sessionId: string;
  onClose: () => void;
}

export function TransferQueuePanel({ sessionId, onClose }: TransferQueuePanelProps) {
  const height = usePanelSize("transfers");
  const basis = usePanelHeight("transfers");
  const transfers = useSessionTransfers(sessionId);
  const rows = React.useMemo(() => buildQueueRows(transfers), [transfers]);
  const summary = React.useMemo(() => summarizeQueue(transfers), [transfers]);
  const clearable = React.useMemo(() => hasClearable(transfers), [transfers]);

  return (
    <>
      <ResizeHandle
        between="row"
        label="Resize transfers"
        sizes="after"
        value={height}
        onResize={(px) => setPanelSize("transfers", px)}
        onReset={() => resetPanelSize("transfers")}
      />
      <section
        aria-label="Transfers"
        data-focus-outline=""
        className="panel toast-aside min-h-16 flex flex-col [container:transfers/size]"
        style={{ flex: `0 1 ${basis}` }}
      >
        <div className="flex flex-col gap-1.5 pl-3 pr-2 py-1 border-b border-separator bg-chrome shrink-0">
          <div className="flex items-center gap-2">
            <ArrowDownUpIcon className="size-3.5 shrink-0 text-support-teal" aria-hidden="true" />
            <Text variant="small-strong" className="flex-1 min-w-0 truncate">
              Transfers
              {summary.pending > 0 ? (
                <span className="ml-1.5 text-tertiary font-normal tabular-nums">
                  {summary.pending} left · {formatSpeed(summary.bytesPerSec)}
                  {summary.etaSeconds !== null && ` · about ${formatDuration(summary.etaSeconds)}`}
                </span>
              ) : (
                <span className="ml-1.5 text-secondary font-normal">{attentionText(summary)}</span>
              )}
            </Text>
            {clearable && (
              <Button variant="transparent" size="small" onClick={() => clearCompleted(sessionId)}>
                Clear Completed
              </Button>
            )}
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={onClose}
              aria-label="Hide transfers"
              title="Hide transfers"
            >
              <ChevronDownIcon className="size-3.5 text-secondary" />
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
            <TransferRows rows={rows} />
          )}
        </ScrollArea>
      </section>
    </>
  );
}
