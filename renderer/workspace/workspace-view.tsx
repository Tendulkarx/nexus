import * as React from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, ProtocolBadge, ResizeHandle, Text, focusRing, toast } from "@renderer/lib/ui";
import {
  TerminalIcon,
  FolderIcon,
  FilePenIcon,
  LaptopIcon,
  ArrowDownUpIcon,
  NetworkIcon,
  ExternalLinkIcon,
  Loader2Icon,
} from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { getSession } from "@renderer/lib/sessions";
import { useSessionStatus } from "@renderer/lib/session-status";
import { popOutSession, reconnectSession } from "@renderer/lib/session-actions";
import { canReopen } from "@renderer/lib/reconnect-policy";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { errorMessage } from "@shared/error-message";
import { SessionDot } from "@renderer/main/shell/session-dot";
import { disconnectedNotice } from "./disconnected-notice";
import { useAutoReconnect } from "./use-auto-reconnect";
import { closeOpenSession, useIsActiveSession } from "@renderer/lib/open-sessions-store";
import { useFilesSidebarSlot } from "@renderer/lib/files-sidebar-slot";
import { useTransfersDockSlot } from "@renderer/lib/transfers-dock-slot";
import { resetPanelSize, setPanelSize, usePanelHeight, usePanelSize } from "@renderer/lib/panel-sizes";
import { useToastClearance } from "@renderer/lib/toast-clearance";
import { getPreferences } from "@renderer/lib/preferences";
import { ipc } from "@renderer/lib/ipc";
import { useSessionDocuments } from "@renderer/lib/editor-documents";
import { onRevealRemote } from "@renderer/lib/remote-cwd-store";
import { useActiveTransferCount } from "@renderer/lib/use-transfers";
import { TransferQueuePanel } from "./transfer-queue/transfer-queue-panel";
import { useTransferQueueOpen } from "./transfer-queue/queue-visibility";
import {
  availablePanels,
  bringForward,
  canHide,
  initialPanels,
  isShown,
  shownPanels,
  togglePanel,
  type PanelContext,
  type SessionPanel,
} from "./panel-layout";
import { PortForwardPanel } from "./port-forwards/port-forward-panel";
import { getSavedPanelLayout, setSavedPanelLayout } from "@renderer/lib/saved-workspaces";

// The heavy views load on first use, so the shell paints before xterm, CodeMirror or noVNC are parsed.
const DualPaneView = React.lazy(() => import("./files/dual-pane-view").then((m) => ({ default: m.DualPaneView })));
const RemoteFilesPanel = React.lazy(() =>
  import("./files/remote-files-panel").then((m) => ({ default: m.RemoteFilesPanel })),
);
const EditorPanel = React.lazy(() => import("./editor/editor-panel").then((m) => ({ default: m.EditorPanel })));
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

const PANEL_LOOKS: Record<SessionPanel, { label: string; title: string; icon: typeof TerminalIcon; color: string }> = {
  files: { label: "Files", title: "Files on the server", icon: FolderIcon, color: "text-support-blue" },
  local: { label: "This Mac", title: "Files on this Mac", icon: LaptopIcon, color: "text-support-green" },
  editor: { label: "Editor", title: "Files open in the editor", icon: FilePenIcon, color: "text-support-orange" },
  terminal: { label: "Terminal", title: "Terminal", icon: TerminalIcon, color: "text-support-magenta" },
};

/** The width of an element, followed as it changes. Keeps the last one while the tab is hidden. */
function useWidth(): [React.RefCallback<HTMLElement>, number] {
  const [width, setWidth] = React.useState(0);
  const ref = React.useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Small, quiet placeholder while a lazily loaded view arrives (usually a frame or two). */
export function ViewFallback() {
  return (
    <div className="h-full flex items-center justify-center" aria-busy="true">
      <Loader2Icon className="size-4 animate-spin text-tertiary" aria-label="Loading" />
    </div>
  );
}

/** The header's transfers toggle. Subscribes to the pending count itself, so progress ticks re-render only this. */
function TransfersButton({ sessionId, open, onClick }: { sessionId: string; open: boolean; onClick: () => void }) {
  const pending = useActiveTransferCount(sessionId);
  return (
    <Button
      variant={open ? "filled" : "transparent"}
      size="small"
      iconOnly
      onClick={onClick}
      aria-pressed={open}
      aria-label={pending > 0 ? `Transfers (${pending} pending)` : "Transfers"}
      title={open ? "Hide transfers" : "Show transfers"}
    >
      <div className="relative">
        <ArrowDownUpIcon className="size-3.5 text-support-teal" />
        {pending > 0 && <span className="absolute -top-1 -right-1 size-1.5 rounded-full bg-accent-fill" />}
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

  const { documents, openRequests } = useSessionDocuments(sessionId);
  const unsavedCount = documents.filter((d) => d.dirty).length;
  const [bodyRef, bodyWidth] = useWidth();
  const [panels, setPanels] = React.useState(
    () =>
      getSavedPanelLayout(sessionId) ??
      initialPanels(
        session ?? { kind: "file", protocol: "sftp", supportsTerminal: false },
        getPreferences().sessions.sshOpensOn,
      ),
  );
  React.useEffect(() => {
    setSavedPanelLayout(sessionId, { ...panels, columns: [...panels.columns] });
  }, [sessionId, panels]);
  const context: PanelContext = {
    hasFiles: session?.kind === "file",
    hasTerminal: session?.kind === "terminal" || (session?.kind === "file" && session.supportsTerminal),
    openDocuments: documents.length,
    width: bodyWidth,
  };
  // A reconnect that came back without files has only its terminal; from then on it counts as opened.
  if (session?.kind === "terminal" && panels.terminal === "unopened") setPanels(bringForward(panels, "terminal"));
  // Opening a file, from the file panes, the Files sidebar or a search, brings the editor forward.
  const [seenRequests, setSeenRequests] = React.useState(openRequests);
  // Only ever counts up: a reconnect in place, which moves the documents, mustn't switch panels.
  if (openRequests > seenRequests) {
    setSeenRequests(openRequests);
    setPanels(bringForward(panels, "editor"));
  }
  const shown = shownPanels(panels, context);
  const hasColumns = shown.columns.length > 0;
  const showLocal = isShown(shown, "local");
  const showRemote = isShown(shown, "files");
  const showEditor = isShown(shown, "editor");
  const showFiles = showLocal || showRemote;
  // The terminal mounts the first time it's shown and then stays mounted, so
  // hiding or collapsing it never kills the shell, and SFTP-first sessions
  // don't open one nobody asked for.
  const terminalOpen = shown.terminal === "open";
  const terminalHeight = usePanelSize("terminal");
  const terminalBasis = usePanelHeight("terminal");
  const filesRatio = usePanelSize("filesRatio");
  const columnsRef = React.useRef<HTMLDivElement>(null);
  const terminalRef = React.useRef<HTMLElement>(null);
  const [editorShown, setEditorShown] = React.useState(0);
  const [showForwards, setShowForwards] = React.useState(false);
  // Opens itself on the session's first transfer unless the user closed it (queue-visibility.ts).
  const { open: showTransfers, toggle: toggleTransfers, close: closeTransfers } = useTransferQueueOpen(sessionId);

  const filesSlot = useFilesSidebarSlot();
  const transfersSlot = useTransfersDockSlot();
  const isActive = useIsActiveSession(sessionId);

  // Files above a terminal: transfers give way first, so both stay usable.
  const stacked = hasColumns && terminalOpen;
  useToastClearance(
    terminalRef,
    columnsRef,
    session !== undefined && (isActive || !inShell) && shown.terminal !== "unopened",
  );

  const status = useSessionStatus(sessionId);
  const disconnected = status.state === "disconnected" && session !== undefined && session.kind !== "display";
  const autoReconnect = useAutoReconnect(sessionId, disconnected && session !== undefined && canReopen(session));
  const notice = disconnectedNotice(
    status.detail ? errorMessage(status.detail) : null,
    unsavedCount > 0,
    autoReconnect.state,
  );

  /**
   * Reconnect in place: a new session from the same profile (or a new local shell) takes over this
   * tab, keeping its position, terminal tabs and splits (lib/session-actions.ts).
   */
  function reconnect() {
    void reconnectSession(sessionId);
  }

  const toggle = useStableCallback((panel: SessionPanel) => {
    if (panel === "editor" && !showEditor) setEditorShown((n) => n + 1);
    setPanels((prev) => togglePanel(prev, context, panel));
  });
  const toggleTerminal = useStableCallback(() => toggle("terminal"));

  // "Show folder on the server" on a finished upload: the panes follow the folder themselves.
  React.useEffect(
    () =>
      onRevealRemote((id) => {
        if (id === sessionId) setPanels((prev) => bringForward(prev, "files"));
      }),
    [sessionId],
  );

  // Toast + refresh when an externally-edited file is saved back to the server.
  React.useEffect(() => {
    const offSaved = ipc.edit.onSaved((e) => {
      toast.success(`Saved "${e.name}" to the server`);
      void qc.invalidateQueries({ queryKey: ["remote", sessionId] });
    });
    const offError = ipc.edit.onError((e) => {
      // Stays: the user is in their editor when this arrives. By file, so trying again replaces it.
      toast.error(`Couldn't save changes: ${errorMessage(e.message)}`, {
        id: `edit-error:${e.path}`,
        duration: Infinity,
      });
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

  const forwardsOpen = !inShell && session.kind === "file" && session.supportsTerminal && showForwards;
  const available = availablePanels(context);
  const transfers = session.kind === "file" && showTransfers && (
    <TransferQueuePanel sessionId={sessionId} onClose={closeTransfers} />
  );

  return (
    <div
      className="h-full flex flex-col"
      data-columns={isActive && hasColumns ? (terminalOpen ? "stacked" : "alone") : undefined}
    >
      {/* A popped-out window has no title bar of its own: this row clears the traffic lights and drags the window. */}
      <div
        className={cn(
          "@container flex items-center justify-between gap-2 shrink-0 h-9 pr-1",
          inShell ? "pl-2" : "drag-region h-11 pl-20",
        )}
      >
        <div className="flex flex-1 items-center gap-2 min-w-0">
          <SessionDot sessionId={session.sessionId} className="size-2" />
          <span className="text-sm font-semibold text-primary truncate">{session.name}</span>
          <ProtocolBadge
            protocol={session.protocol}
            size="small"
            hideIcon
            className="hidden @lg:inline-flex shrink-0"
          />
          <span className="hidden @2xl:inline text-xs text-secondary truncate">
            {session.username ? `${session.username}@` : ""}
            {session.host}
          </span>
        </div>

        <div className="no-drag flex items-center gap-1 shrink-0">
          {available.length > 1 && (
            <div
              role="group"
              aria-label="Panels"
              className="flex items-center gap-0.5 rounded-medium bg-control-subtle p-0.5 mr-1"
            >
              {available.map((panel) => {
                const { label, title, icon: Icon, color } = PANEL_LOOKS[panel];
                const on = isShown(shown, panel);
                const fixed = on && !canHide(shown, panel);
                const name = panel === "editor" ? `${label} (${documents.length})` : label;
                return (
                  <button
                    key={panel}
                    type="button"
                    aria-pressed={on}
                    aria-disabled={fixed || undefined}
                    aria-label={name}
                    title={fixed ? `${title} (the only panel showing)` : `${on ? "Hide" : "Show"}: ${title}`}
                    onClick={() => toggle(panel)}
                    className={cn(
                      "flex items-center gap-1.5 h-6 px-2 rounded-[6px] text-xs transition-colors",
                      focusRing,
                      on ? "bg-control text-primary" : "text-secondary hover:bg-control-subtle hover:text-primary",
                    )}
                  >
                    <Icon className={cn("size-3.5", color)} aria-hidden="true" />
                    <span className="hidden @xl:inline">{name}</span>
                    {panel === "editor" && unsavedCount > 0 && (
                      <span
                        className="size-1.5 rounded-full bg-accent"
                        role="img"
                        aria-label={`${unsavedCount} with unsaved changes`}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}
          {!inShell && session.kind === "file" && session.supportsTerminal && (
            <Button
              variant={forwardsOpen ? "filled" : "transparent"}
              size="small"
              iconOnly
              onClick={() => setShowForwards((v) => !v)}
              aria-pressed={forwardsOpen}
              aria-label="Port forwards"
              title={forwardsOpen ? "Hide port forwards" : "Show port forwards"}
            >
              <NetworkIcon className="size-3.5 text-support-orange" />
            </Button>
          )}
          {session.kind === "file" && (
            <TransfersButton sessionId={sessionId} open={showTransfers} onClick={toggleTransfers} />
          )}
          {canPopOut && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              onClick={() => void popOutSession(sessionId)}
              aria-label="Open in new window"
              title="Open in new window"
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {disconnected && (
        <div
          role="status"
          className="mb-1 flex flex-wrap items-center gap-3 rounded-panel px-3 py-2 bg-support-red/15 text-sm shrink-0 short-window:gap-2 short-window:py-1 short-window:text-xs"
        >
          {/* A long reason scrolls in a short window rather than taking the panels' room. */}
          <span
            className="flex-1 min-w-0 text-primary select-text short-window:max-h-12 short-window:overflow-y-auto"
            title={notice.map((part) => part.text).join(" ")}
          >
            {notice.map(({ text, extra, quiet }) => (
              <span
                key={quiet ? "reconnect" : text}
                className={cn(extra && "short-window:sr-only", quiet && "text-secondary")}
              >
                {text}{" "}
              </span>
            ))}
          </span>
          {autoReconnect.state.phase === "waiting" && (
            <Button variant="transparent" size="small" className="short-window:h-6" onClick={autoReconnect.cancel}>
              Cancel
            </Button>
          )}
          {canReopen(session) && (
            <Button
              variant="accent"
              size="small"
              className="short-window:h-6"
              onClick={reconnect}
              disabled={autoReconnect.state.phase === "connecting"}
            >
              {autoReconnect.state.phase === "waiting" ? "Reconnect Now" : "Reconnect"}
            </Button>
          )}
        </div>
      )}

      {session.kind === "terminal" && !disconnected && documents.length > 0 && (
        <div
          role="status"
          className="mb-1 rounded-panel px-3 py-2 bg-support-yellow/15 text-sm text-primary select-text shrink-0 short-window:py-1 short-window:text-xs"
        >
          This connection has no file access right now, so the files open in the editor can't be saved. They're kept
          here; reconnect once the server offers SFTP again.
        </div>
      )}

      {session.kind === "display" ? (
        // Remote Desktop (rdp) — no file browsing/terminal/transfers, just
        // the embedded native remote-desktop view filling the rest of the tab. Square at the
        // bottom: the native view is a rectangle that HTML can't clip.
        <div className="panel flex-1 min-h-0 rounded-b-none">
          <React.Suspense fallback={<ViewFallback />}>
            {/* Keyed by session: a reconnect in place gives the viewer a fresh start on the new session. */}
            {session.protocol === "vnc" ? (
              <VncPane key={session.sessionId} session={session} isVisible={isActive || !inShell} />
            ) : (
              <RemoteDesktopPane key={session.sessionId} session={session} />
            )}
          </React.Suspense>
        </div>
      ) : (
        // One fixed arrangement for every other session, so nothing is ever moved to another parent:
        // panels are only hidden, and a reconnect that gains or loses file access keeps its shells.
        // The wrapper is what's left under any banner, so the minimum heights can't add up to more than that.
        <div className="flex-1 min-h-0 flex flex-col">
          <div
            className={cn(
              "flex-1 flex",
              stacked ? "min-h-[min(18.75rem,calc(100%-4.375rem))]" : "min-h-[min(13rem,55%)]",
            )}
          >
            <div ref={bodyRef} className="flex-1 min-w-0 flex flex-col">
              <div
                ref={columnsRef}
                className={cn(
                  "flex flex-1 basis-0",
                  // The terminal's own minimum and the gap come out of this first, so nothing overflows.
                  stacked ? "min-h-[min(13.125rem,calc(100%-5.625rem))]" : "min-h-0",
                  !hasColumns && "hidden",
                )}
              >
                {session.kind === "file" && (
                  <div
                    className={cn("min-w-0 basis-0", !showFiles && "hidden")}
                    style={{ flexGrow: showEditor ? filesRatio : 1, minWidth: showEditor ? 200 : undefined }}
                  >
                    <React.Suspense fallback={<ViewFallback />}>
                      <DualPaneView
                        session={session}
                        showLocal={showLocal}
                        showRemote={showRemote}
                        allowCompare={inShell}
                      />
                    </React.Suspense>
                  </div>
                )}
                {showFiles && showEditor && (
                  <ResizeHandle
                    between="column"
                    label="Resize files and editor"
                    sizes="before"
                    value={filesRatio * 100}
                    onResize={(px) => setPanelSize("filesRatio", px / (columnsRef.current?.clientWidth || 1))}
                    onReset={() => resetPanelSize("filesRatio")}
                  />
                )}
                {documents.length > 0 && (
                  <section
                    aria-label="Editor"
                    data-focus-outline=""
                    className={cn("panel min-w-0 basis-0", !showEditor && "hidden")}
                    style={{ flexGrow: showFiles ? 1 - filesRatio : 1, minWidth: showFiles ? 260 : undefined }}
                  >
                    <React.Suspense fallback={<ViewFallback />}>
                      <EditorPanel sessionId={sessionId} visible={showEditor} shownByUser={editorShown} />
                    </React.Suspense>
                  </section>
                )}
              </div>

              {shown.terminal !== "unopened" &&
                hasColumns &&
                (terminalOpen ? (
                  <ResizeHandle
                    between="row"
                    label="Resize terminal"
                    sizes="after"
                    value={terminalHeight}
                    onResize={(px) => setPanelSize("terminal", px)}
                    onReset={() => resetPanelSize("terminal")}
                  />
                ) : (
                  <div className="h-1.5 shrink-0" />
                ))}
              {shown.terminal !== "unopened" && (
                <section
                  ref={terminalRef}
                  aria-label="Terminal"
                  data-focus-outline=""
                  className={cn("panel", terminalOpen && "min-h-21")}
                  style={{ flex: !terminalOpen ? "none" : hasColumns ? `0 1 ${terminalBasis}` : "1 1 0" }}
                >
                  <React.Suspense fallback={<ViewFallback />}>
                    <TerminalTabs
                      session={session}
                      isVisible={terminalOpen}
                      collapsed={!terminalOpen}
                      onToggleCollapsed={hasColumns ? toggleTerminal : undefined}
                    />
                  </React.Suspense>
                </section>
              )}
            </div>
            {forwardsOpen && (
              <section aria-label="Port forwards" className="panel ml-1 w-64 shrink-0">
                <PortForwardPanel sessionId={session.sessionId} />
              </section>
            )}
          </div>

          {/* The main window docks transfers beside the icon rail, under the sidebar too. */}
          {inShell
            ? transfers &&
              transfersSlot &&
              createPortal(<div className={isActive ? "contents" : "hidden"}>{transfers}</div>, transfersSlot)
            : transfers}

          {/* The shell's Files sidebar, showing this session's browser only while its tab is active. */}
          {filesSlot &&
            session.kind === "file" &&
            createPortal(
              <div className={cn("h-full", !isActive && "hidden")}>
                <React.Suspense fallback={<ViewFallback />}>
                  <RemoteFilesPanel session={session} />
                </React.Suspense>
              </div>,
              filesSlot,
            )}
        </div>
      )}
    </div>
  );
});
