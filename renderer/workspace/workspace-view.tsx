import * as React from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, PanelGroup, Panel, Text, toast } from "@renderer/lib/ui";
import {
  TerminalIcon,
  FolderIcon,
  ArrowDownToLineIcon,
  NetworkIcon,
  ExternalLinkIcon,
  Loader2Icon,
} from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { getSession } from "@renderer/lib/sessions";
import { useSessionStatus } from "@renderer/lib/session-status";
import { popOutSession, reconnectSession } from "@renderer/lib/session-actions";
import { canReopen } from "@renderer/lib/reconnect-policy";
import { errorMessage } from "@shared/error-message";
import { SessionDot } from "@renderer/main/shell/session-dot";
import { MAX_AUTO_RECONNECT_ATTEMPTS, useAutoReconnect, type AutoReconnectState } from "./use-auto-reconnect";
import { closeOpenSession, useIsActiveSession } from "@renderer/lib/open-sessions-store";
import { useFilesSidebarSlot } from "@renderer/lib/files-sidebar-slot";
import { getPreferences } from "@renderer/lib/preferences";
import { ipc } from "@renderer/lib/ipc";
import { useActiveTransferCount } from "@renderer/lib/use-transfers";
import { TransferQueuePanel } from "./transfer-queue/transfer-queue-panel";
import { useTransferQueueOpen } from "./transfer-queue/queue-visibility";
import { PortForwardPanel } from "./port-forwards/port-forward-panel";
import type { SessionInfo } from "@shared/ipc-contract";

// The heavy views load on first use, so the shell paints before xterm, CodeMirror or noVNC are parsed.
const DualPaneView = React.lazy(() => import("./files/dual-pane-view").then((m) => ({ default: m.DualPaneView })));
const RemoteFilesPanel = React.lazy(() =>
  import("./files/remote-files-panel").then((m) => ({ default: m.RemoteFilesPanel })),
);
const TerminalTabs = React.lazy(() => import("./terminal/terminal-tabs").then((m) => ({ default: m.TerminalTabs })));
const VncPane = React.lazy(() => import("./remote-desktop/vnc-pane").then((m) => ({ default: m.VncPane })));
const RemoteDesktopPane = React.lazy(() =>
  import("./remote-desktop/remote-desktop-pane").then((m) => ({ default: m.RemoteDesktopPane })),
);

interface WorkspaceViewProps {
  sessionId: string;
  /**
   * Set only by the main window's AppShell: shows the button that pops this
   * session into its own BrowserWindow (see main/windows/session-window.ts)
   * and removes it from the main window's tab list. The popped-out window
   * renders this same component without it.
   */
  canPopOut?: boolean;
}

/** What fills a file session's tab: its terminal, or the dual-pane file browser. */
type MainView = "terminal" | "files";

/** SSH profiles open on Settings › Sessions' choice (terminal by default); SFTP/FTP (and anything without a shell) open on files. */
function defaultMainView(session: Pick<SessionInfo, "protocol" | "supportsTerminal">): MainView {
  if (!session.supportsTerminal || session.protocol !== "ssh") return "files";
  return getPreferences().sessions.sshOpensOn;
}

/** What the disconnected banner says about the automatic reconnect. */
function autoReconnectText(state: AutoReconnectState): string | null {
  switch (state.phase) {
    case "waiting":
      return `Reconnecting in ${state.secondsLeft} s (attempt ${state.attempt} of ${MAX_AUTO_RECONNECT_ATTEMPTS})…`;
    case "connecting":
      return `Reconnecting (attempt ${state.attempt} of ${MAX_AUTO_RECONNECT_ATTEMPTS})…`;
    case "gave-up":
      return state.error ? `Couldn't reconnect: ${state.error}` : "Couldn't reconnect.";
    default:
      return null;
  }
}

/** Small, quiet placeholder while a lazily loaded view arrives (usually a frame or two). */
export function ViewFallback() {
  return (
    <div className="h-full flex items-center justify-center" aria-busy="true">
      <Loader2Icon className="size-4 animate-spin text-tertiary" aria-label="Loading" />
    </div>
  );
}

/** The header's transfer-queue toggle. Subscribes to the queue's pending count itself, so progress ticks re-render only this. */
function TransferQueueButton({ sessionId, onClick }: { sessionId: string; onClick: () => void }) {
  const pending = useActiveTransferCount(sessionId);
  return (
    <Button
      variant="transparent"
      size="small"
      iconOnly
      onClick={onClick}
      aria-label={pending > 0 ? `Toggle transfer queue (${pending} pending)` : "Toggle transfer queue"}
    >
      <div className="relative">
        <ArrowDownToLineIcon className="size-3.5" />
        {pending > 0 && <span className="absolute -top-1 -right-1 size-1.5 rounded-full bg-accent" />}
      </div>
    </Button>
  );
}

/**
 * One session tab. Memoised on its (primitive) props: switching tabs, other
 * sessions' activity and transfer progress don't re-render it.
 */
export const WorkspaceView = React.memo(function WorkspaceView({ sessionId, canPopOut = false }: WorkspaceViewProps) {
  const qc = useQueryClient();
  const session = getSession(sessionId);
  // In the main window the shell provides the Files and Tunnels sidebars; a
  // popped-out window has neither, so it keeps the in-tab port forwards panel.
  const inShell = canPopOut;

  const [mainView, setMainView] = React.useState<MainView>(() => (session ? defaultMainView(session) : "files"));
  // The terminal mounts the first time it's shown and then stays mounted, so
  // switching views never kills the shell, and SFTP-first sessions don't open
  // one nobody asked for.
  const [terminalMounted, setTerminalMounted] = React.useState(mainView === "terminal");
  const [showForwards, setShowForwards] = React.useState(false);
  // Opens itself on the session's first transfer unless the user closed it (queue-visibility.ts).
  const { open: showTransfers, toggle: toggleTransfers, close: closeTransfers } = useTransferQueueOpen(sessionId);

  const filesSlot = useFilesSidebarSlot();
  const isActive = useIsActiveSession(sessionId);

  const status = useSessionStatus(sessionId);
  const disconnected = status.state === "disconnected" && session !== undefined && session.kind !== "display";
  const autoReconnect = useAutoReconnect(sessionId, disconnected && session !== undefined && canReopen(session));
  const autoText = autoReconnectText(autoReconnect.state);

  /**
   * Reconnect in place: a new session from the same profile (or a new local shell) takes over this
   * tab, keeping its position, terminal tabs and splits (lib/session-actions.ts).
   */
  function reconnect() {
    void reconnectSession(sessionId);
  }

  function showView(view: MainView) {
    setMainView(view);
    if (view === "terminal") setTerminalMounted(true);
  }

  // Toast + refresh when an externally-edited file is saved back to the server.
  React.useEffect(() => {
    const offSaved = ipc.edit.onSaved((e) => {
      toast.success(`Saved "${e.name}" to the server`);
      void qc.invalidateQueries({ queryKey: ["remote", sessionId] });
    });
    const offError = ipc.edit.onError((e) => {
      toast.error(`Couldn't save changes: ${errorMessage(e.message)}`);
    });
    return () => {
      offSaved();
      offError();
    };
  }, [qc, sessionId]);

  if (!session) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3">
        <div className="drag-region fixed top-0 left-0 right-0 h-13" />
        <Text color="secondary">Session not found</Text>
        <Button variant="accent" onClick={() => closeOpenSession(sessionId)}>
          Back to Connections
        </Button>
      </div>
    );
  }

  const canSwitch = session.kind === "file" && session.supportsTerminal;
  const forwardsOpen = !inShell && canSwitch && showForwards;

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-separator pl-4 pr-3 py-1.5 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <SessionDot sessionId={session.sessionId} className="size-2" />
          <span className="text-sm font-semibold text-primary truncate">{session.name}</span>
          <span className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-accent/15 text-accent">
            {session.protocol}
          </span>
          <span className="text-xs text-secondary truncate">
            {session.username ? `${session.username}@` : ""}
            {session.host}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {canSwitch && (
            <div
              role="radiogroup"
              aria-label="Show"
              className="flex items-center rounded-medium bg-control-subtle p-0.5 mr-1"
            >
              {(
                [
                  { view: "terminal", label: "Terminal", icon: TerminalIcon },
                  { view: "files", label: "Files", icon: FolderIcon },
                ] as const
              ).map(({ view, label, icon: Icon }) => (
                <button
                  key={view}
                  type="button"
                  role="radio"
                  aria-checked={mainView === view}
                  onClick={() => showView(view)}
                  className={cn(
                    "flex items-center gap-1.5 h-6 px-2.5 rounded-[6px] text-xs transition-colors",
                    mainView === view ? "bg-[var(--bg)] text-primary shadow-sm" : "text-secondary hover:text-primary",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
          )}
          {!inShell && canSwitch && (
            <Button
              variant={forwardsOpen ? "filled" : "transparent"}
              size="small"
              iconOnly
              onClick={() => setShowForwards((v) => !v)}
              aria-label="Toggle port forwards panel"
            >
              <NetworkIcon className="size-3.5" />
            </Button>
          )}
          {session.kind === "file" && <TransferQueueButton sessionId={sessionId} onClick={toggleTransfers} />}
          {canPopOut && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => void popOutSession(sessionId)}
              aria-label="Open in new window"
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {disconnected && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 px-4 py-2 border-b border-separator bg-support-red/10 text-sm shrink-0"
        >
          <span className="flex-1 min-w-0 text-primary select-text">
            Disconnected{status.detail ? `: ${errorMessage(status.detail)}` : ""}. The terminal and file views below
            are no longer live.
            {autoText && <span className="ml-1 text-secondary">{autoText}</span>}
          </span>
          {autoReconnect.state.phase === "waiting" && (
            <Button variant="transparent" size="small" onClick={autoReconnect.cancel}>
              Cancel
            </Button>
          )}
          {canReopen(session) && (
            <Button
              variant="accent"
              size="small"
              onClick={reconnect}
              disabled={autoReconnect.state.phase === "connecting"}
            >
              {autoReconnect.state.phase === "waiting" ? "Reconnect Now" : "Reconnect"}
            </Button>
          )}
        </div>
      )}

      {session.kind === "display" ? (
        // Remote Desktop (rdp) — no file browsing/terminal/transfers, just
        // the embedded native remote-desktop view filling the rest of the tab.
        <div className="flex-1 min-h-0">
          <React.Suspense fallback={<ViewFallback />}>
            {/* Keyed by session: a reconnect in place gives the viewer a fresh start on the new session. */}
            {session.protocol === "vnc" ? (
              <VncPane key={session.sessionId} session={session} isVisible={isActive || !inShell} />
            ) : (
              <RemoteDesktopPane key={session.sessionId} session={session} />
            )}
          </React.Suspense>
        </div>
      ) : session.kind === "terminal" ? (
        // Mosh and local shells — terminal-only, no filesystem.
        <div className="flex-1 min-h-0">
          <React.Suspense fallback={<ViewFallback />}>
            <TerminalTabs session={session} isVisible={true} />
          </React.Suspense>
        </div>
      ) : (
        <>
          <PanelGroup storageKey="workspace-horizontal" className="flex-1 min-h-0">
            <Panel id="workspace-main" className="h-full relative">
              {terminalMounted && (
                <div className={cn("absolute inset-0", mainView !== "terminal" && "hidden")}>
                  <React.Suspense fallback={<ViewFallback />}>
                    <TerminalTabs session={session} isVisible={mainView === "terminal"} />
                  </React.Suspense>
                </div>
              )}
              <div className={cn("absolute inset-0", mainView !== "files" && "hidden")}>
                <React.Suspense fallback={<ViewFallback />}>
                  <DualPaneView session={session} />
                </React.Suspense>
              </div>
            </Panel>
            {forwardsOpen && (
              <Panel id="workspace-forwards" defaultSize={26} minSize={220} className="h-full">
                <PortForwardPanel sessionId={session.sessionId} />
              </Panel>
            )}
          </PanelGroup>

          {showTransfers && <TransferQueuePanel sessionId={sessionId} onClose={closeTransfers} />}

          {/* The shell's Files sidebar, showing this session's browser only while its tab is active. */}
          {filesSlot &&
            createPortal(
              <div className={cn("h-full", !isActive && "hidden")}>
                <React.Suspense fallback={<ViewFallback />}>
                  <RemoteFilesPanel session={session} />
                </React.Suspense>
              </div>,
              filesSlot,
            )}
        </>
      )}
    </div>
  );
});
