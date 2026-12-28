/**
 * Bottom status bar: what the active tab is connected to, plus app-wide
 * state that's otherwise easy to miss: transfers running or needing
 * attention (opens the Transfers tab), and Broadcast. Both appear only when
 * there's something to say.
 */
import * as React from "react";
import { ArrowDownUpIcon, RadioIcon } from "lucide-react";
import { getSession } from "@renderer/lib/sessions";
import { useActiveView, useOpenSessionOrder } from "@renderer/lib/open-sessions-store";
import { useBroadcastGroup } from "@renderer/lib/terminal-broadcast-store";
import { useTransfersText } from "@renderer/lib/use-transfers";
import { transferStatusText } from "@renderer/lib/transfer-overview";
import { focusRing } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { openTool, parseToolTab, TOOL_INFO } from "@renderer/tools/tool-tabs";

const KIND_LABEL = { file: "Files + terminal", display: "Remote desktop", terminal: "Terminal" } as const;

export function StatusBar() {
  const order = useOpenSessionOrder();
  const active = useActiveView();
  const broadcast = useBroadcastGroup();
  const session = active === "connections" ? undefined : getSession(active);
  const toolId = parseToolTab(active);
  const sessionIds = React.useMemo(() => order.filter((id) => !parseToolTab(id)), [order]);
  const transfers = useTransfersText(transferStatusText);

  const items = session
    ? [
        session.protocol.toUpperCase(),
        `${session.username ? `${session.username}@` : ""}${session.host}`,
        session.kind === "file" && !session.supportsTerminal ? "Files" : KIND_LABEL[session.kind],
      ]
    : [toolId ? TOOL_INFO[toolId].name : "Connections"];
  items.push(`${sessionIds.length} open session${sessionIds.length === 1 ? "" : "s"}`);

  return (
    <footer className="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-2 py-1 text-[11px] text-secondary shrink-0">
      {items.map((item) => (
        <span key={item}>{item}</span>
      ))}
      {(transfers || broadcast.size > 0) && (
        <span className="ml-auto flex items-center gap-3">
          {transfers && (
            <button
              type="button"
              onClick={() => openTool("transfers")}
              title="Show all transfers"
              className={cn("flex items-center gap-1.5 rounded hover:text-primary", focusRing)}
            >
              <ArrowDownUpIcon className="size-3" aria-hidden="true" />
              <span role="status">{transfers}</span>
            </button>
          )}
          {broadcast.size > 0 && (
            <span
              className="flex items-center gap-1.5 rounded px-1.5 py-0.5 bg-support-yellow/20 text-primary"
              role="status"
            >
              <RadioIcon className="size-3 text-support-yellow" aria-hidden="true" />
              Broadcast: typing goes to {broadcast.size} terminal{broadcast.size === 1 ? "" : "s"}
            </span>
          )}
        </span>
      )}
    </footer>
  );
}
