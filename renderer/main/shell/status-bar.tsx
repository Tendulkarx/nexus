/**
 * Bottom status bar: what the active tab is connected to, plus app-wide
 * state that's otherwise easy to miss: running transfers and Broadcast.
 * Both appear only while something is happening.
 */
import * as React from "react";
import { ArrowDownUpIcon, RadioIcon } from "lucide-react";
import { getSession } from "@renderer/lib/sessions";
import { useActiveView, useOpenSessionOrder } from "@renderer/lib/open-sessions-store";
import { useBroadcastGroup } from "@renderer/lib/terminal-broadcast-store";
import { useSessionTransfers } from "@renderer/lib/use-transfers";
import {
  NO_TRANSFERS,
  addSummaries,
  formatTransferSummary,
  summariseTransfers,
  transferPercent,
  type TransferSummary,
} from "@renderer/lib/transfer-summary";
import { parseToolTab, TOOL_INFO } from "@renderer/tools/tool-tabs";

const KIND_LABEL = { file: "Files + terminal", display: "Remote desktop", terminal: "Terminal" } as const;

/** Same text in the status bar: equal counts and whole percent. */
function sameDisplay(a: TransferSummary, b: TransferSummary): boolean {
  return a.count === b.count && transferPercent(a) === transferPercent(b);
}

/** Subscribes to one session's transfers and reports their summary; renders nothing. */
function SessionTransferProbe({
  sessionId,
  onChange,
}: {
  sessionId: string;
  onChange: (sessionId: string, summary: TransferSummary | null) => void;
}) {
  const items = useSessionTransfers(sessionId);
  const summary = React.useMemo(() => summariseTransfers(items), [items]);
  React.useEffect(() => onChange(sessionId, summary), [onChange, sessionId, summary]);
  React.useEffect(() => () => onChange(sessionId, null), [onChange, sessionId]);
  return null;
}

/** Queued and running transfers across this window's sessions. */
function useTransferSummary(sessionIds: readonly string[]): {
  summary: TransferSummary;
  probes: React.ReactNode;
} {
  const [bySession, setBySession] = React.useState<ReadonlyMap<string, TransferSummary>>(new Map());
  const onChange = React.useCallback((sessionId: string, summary: TransferSummary | null) => {
    setBySession((prev) => {
      const current = prev.get(sessionId);
      if (summary === null || summary.count === 0) {
        if (!current) return prev;
        const next = new Map(prev);
        next.delete(sessionId);
        return next;
      }
      if (current && sameDisplay(current, summary)) return prev;
      return new Map(prev).set(sessionId, summary);
    });
  }, []);
  const summary = bySession.size === 0 ? NO_TRANSFERS : addSummaries(bySession.values());
  const probes = sessionIds.map((id) => <SessionTransferProbe key={id} sessionId={id} onChange={onChange} />);
  return { summary, probes };
}

export function StatusBar() {
  const order = useOpenSessionOrder();
  const active = useActiveView();
  const broadcast = useBroadcastGroup();
  const session = active === "connections" ? undefined : getSession(active);
  const toolId = parseToolTab(active);
  const sessionIds = React.useMemo(() => order.filter((id) => !parseToolTab(id)), [order]);
  const { summary, probes } = useTransferSummary(sessionIds);
  const transfers = formatTransferSummary(summary);

  const items = session
    ? [session.protocol.toUpperCase(), `${session.username ? `${session.username}@` : ""}${session.host}`, KIND_LABEL[session.kind]]
    : [toolId ? TOOL_INFO[toolId].name : "Connections"];
  items.push(`${sessionIds.length} open session${sessionIds.length === 1 ? "" : "s"}`);

  return (
    <footer className="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-1 border-t border-separator bg-chrome text-[11px] text-secondary shrink-0">
      {probes}
      {items.map((item) => (
        <span key={item}>{item}</span>
      ))}
      {(transfers || broadcast.size > 0) && (
        <span className="ml-auto flex items-center gap-3">
          {transfers && (
            <span className="flex items-center gap-1.5" role="status" title="Queued and running transfers">
              <ArrowDownUpIcon className="size-3" aria-hidden="true" />
              {transfers}
            </span>
          )}
          {broadcast.size > 0 && (
            <span className="flex items-center gap-1.5 rounded px-1.5 py-0.5 bg-support-yellow/20 text-primary" role="status">
              <RadioIcon className="size-3 text-support-yellow" aria-hidden="true" />
              Broadcast: typing goes to {broadcast.size} terminal{broadcast.size === 1 ? "" : "s"}
            </span>
          )}
        </span>
      )}
    </footer>
  );
}
