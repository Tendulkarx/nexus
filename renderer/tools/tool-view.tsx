import * as React from "react";
import type { ComponentType } from "react";
import {
  Loader2Icon,
  RadarIcon,
  NetworkIcon,
  DiffIcon,
  FolderTreeIcon,
  BeerIcon,
  CalendarClockIcon,
  ArrowDownUpIcon,
  ScrollTextIcon,
  KeyRoundIcon,
} from "lucide-react";
import type { ToolId } from "./tool-tabs";

export const TOOL_ICONS: Record<ToolId, ComponentType<{ className?: string }>> = {
  transfers: ArrowDownUpIcon,
  "port-scanner": RadarIcon,
  "network-scanner": NetworkIcon,
  diff: DiffIcon,
  "folder-compare": FolderTreeIcon,
  homebrew: BeerIcon,
  cron: CalendarClockIcon,
  "ssh-keys": KeyRoundIcon,
  "remote-log": ScrollTextIcon,
};

/** Props every tool may use: whether its tab is in front (e.g. to stop polling while hidden). */
export interface ToolProps {
  isVisible: boolean;
}

// Each tool is its own chunk, loaded the first time its tab opens.
const TOOL_COMPONENTS: Record<ToolId, React.LazyExoticComponent<ComponentType<ToolProps>>> = {
  transfers: React.lazy(() =>
    import("@renderer/workspace/transfer-queue/transfers-view").then((m) => ({ default: m.TransfersView })),
  ),
  "port-scanner": React.lazy(() => import("./port-scanner").then((m) => ({ default: m.PortScannerTool }))),
  "network-scanner": React.lazy(() => import("./network-scanner").then((m) => ({ default: m.NetworkScannerTool }))),
  diff: React.lazy(() => import("./diff-tool").then((m) => ({ default: m.DiffTool }))),
  "folder-compare": React.lazy(() => import("./folder-compare").then((m) => ({ default: m.FolderCompareTool }))),
  homebrew: React.lazy(() => import("./homebrew-tool").then((m) => ({ default: m.HomebrewTool }))),
  cron: React.lazy(() => import("./cron-tool").then((m) => ({ default: m.CronTool }))),
  "ssh-keys": React.lazy(() => import("./ssh-key-tool").then((m) => ({ default: m.SshKeyTool }))),
  "remote-log": React.lazy(() => import("./remote-log-tool").then((m) => ({ default: m.RemoteLogTool }))),
};

function ToolFallback() {
  return (
    <div className="h-full flex items-center justify-center" aria-busy="true">
      <Loader2Icon className="size-4 animate-spin text-tertiary" aria-label="Loading" />
    </div>
  );
}

export const ToolView = React.memo(function ToolView({ id, isVisible = true }: { id: ToolId; isVisible?: boolean }) {
  const Tool = TOOL_COMPONENTS[id];
  return (
    <React.Suspense fallback={<ToolFallback />}>
      <Tool isVisible={isVisible} />
    </React.Suspense>
  );
});
