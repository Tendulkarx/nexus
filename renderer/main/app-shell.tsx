/**
 * App-level shell: title bar, icon rail + sidebar, session tab strip, the
 * main area and a status bar. Keeps every open session's WorkspaceView
 * mounted (visibility toggled, not unmounted) so terminal/file state survives
 * switching tabs. ConnectionManagerView is always mounted too: it owns the
 * new-connection and connect flows the title bar and Sessions sidebar trigger.
 *
 * Tabs: arrow keys move between them (roving tabindex), middle-click or the
 * close button closes, right-click has Duplicate / Reconnect / Close / Close
 * Others / Close Tabs to the Right / Move to New Window, and session tabs can
 * be dragged to reorder. Each tab is keyed by getTabKey(), which survives a
 * reconnect in place, so its views stay mounted on the new session.
 */
import * as React from "react";
import { XIcon, LayoutGridIcon, SearchIcon, PlusIcon, SettingsIcon, SquareTerminalIcon, RadioIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import {
  AlertDialog,
  Button,
  ProtocolBadge,
  ResizeHandle,
  TrafficLightInsetContext,
  focusRing,
} from "@renderer/lib/ui";
import {
  acknowledgeBroadcastWarning,
  shouldWarnBeforeBroadcast,
  toggleAllBroadcasting,
  useBroadcastGroup,
  useLiveTerminalCount,
} from "@renderer/lib/terminal-broadcast-store";
import { getPreferences } from "@renderer/lib/preferences";
import { getSession } from "@renderer/lib/sessions";
import {
  getOpenSessions,
  getTabKey,
  moveOpenSession,
  setActiveView,
  useActiveView,
  useIsActiveSession,
  useOpenSessionOrder,
} from "@renderer/lib/open-sessions-store";
import { useTransferListingRefresh } from "@renderer/lib/use-transfer-listing-refresh";
import { usePersistedState } from "@renderer/lib/hooks";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import {
  NEW_CONNECTION_EVENT,
  OPEN_PALETTE_EVENT,
  dispatchSplit,
  MENU_ACTION_EVENT,
  MENU_ACTIONS,
  parseSelectTabAction,
  parseSidebarAction,
  type MenuActionEventDetail,
} from "@renderer/lib/menu-events";
import { openLocalShell } from "@renderer/lib/local-shell";
import {
  applyTerminalZoom,
  closeOtherTabs,
  closeTabs,
  closeTabsToTheRight,
  disconnectSession,
  duplicateSession,
  popOutSession,
  reconnectSession,
} from "@renderer/lib/session-actions";
import { SessionPromptsHost } from "@renderer/lib/session-prompts";
import { canReopen } from "@renderer/lib/reconnect-policy";
import {
  CONNECTIONS_TAB,
  adjacentTab,
  dropIndex,
  otherTabs,
  rovingTarget,
  stripTabs,
  tabByNumber,
  tabsToTheRight,
} from "@renderer/lib/tab-navigation";
import { ConnectionManagerView } from "@renderer/connection-manager/connection-manager-view";
import { WorkspaceView } from "@renderer/workspace/workspace-view";
import { CommandPalette } from "@renderer/command-palette/command-palette";
import { IconRail, SIDEBAR_VIEW_LABEL, type SidebarView } from "./shell/icon-rail";
import { SessionsSidebar } from "./shell/sessions-sidebar";
import { TunnelsSidebar, FilesSidebar, ToolsSidebar } from "./shell/secondary-views";
import { ServersSidebar } from "./shell/servers-sidebar";
import { StatusBar } from "./shell/status-bar";
import { SessionDot } from "./shell/session-dot";
import { ThemeToggleButton } from "./shell/theme-toggle";
import { buildSessionTabMenu, sessionTabCommandFor } from "./shell/session-tab-menu";
import { setFilesSidebarSlot } from "@renderer/lib/files-sidebar-slot";
import { setTransfersDockSlot } from "@renderer/lib/transfers-dock-slot";
import { resetPanelSize, setPanelSize, usePanelSize } from "@renderer/lib/panel-sizes";
import { parseToolTab, TOOL_INFO } from "@renderer/tools/tool-tabs";
import { ToolView, TOOL_ICONS } from "@renderer/tools/tool-view";
import { usePreferences } from "@renderer/lib/preferences";
import { formatAccelerator } from "@shared/shortcuts";

const SIDEBAR_VIEWS: readonly SidebarView[] = ["sessions", "files", "tunnels", "tools", "servers"];

const TAB_LOOK = "h-7 shrink-0 rounded-medium border transition-colors";
const TAB_ACTIVE = "bg-bg border-field text-primary";
const TAB_INACTIVE = "border-transparent text-secondary hover:bg-control-subtle hover:text-primary";
const STRIP_BUTTON =
  "flex size-7 items-center justify-center shrink-0 rounded-medium text-secondary hover:bg-control-subtle hover:text-primary";

/** dataTransfer type for a session tab being dragged, so drops from elsewhere (files) are ignored. */
const TAB_DRAG_TYPE = "application/x-nexus-tab";

function openNewConnection() {
  setActiveView("connections");
  window.dispatchEvent(new CustomEvent(NEW_CONNECTION_EVENT));
}

/** The active session tab, or null when Connections or a tool is in front. */
function activeSessionId(): string | null {
  const { active } = getOpenSessions();
  return active === CONNECTIONS_TAB || parseToolTab(active) ? null : active;
}

/** Moves keyboard focus to a tab in the strip (roving tabindex). */
function focusTab(id: string) {
  const el = document.querySelector<HTMLElement>(`[data-strip-tab="${CSS.escape(id)}"]`);
  el?.focus();
}

function onStripKeyDown(e: React.KeyboardEvent, id: string) {
  const target = rovingTarget(stripTabs(getOpenSessions().order), id, e.key);
  if (target === null) return;
  e.preventDefault();
  setActiveView(target);
  focusTab(target);
}

async function showTabMenu(e: React.MouseEvent, tabId: string) {
  e.preventDefault();
  const { order } = getOpenSessions();
  const session = getSession(tabId);
  const menu = buildSessionTabMenu({
    isSession: !parseToolTab(tabId),
    canReopen: session !== undefined && canReopen(session),
    hasOtherTabs: otherTabs(order, tabId).length > 0,
    hasTabsToTheRight: tabsToTheRight(order, tabId).length > 0,
  });
  const { commandId } = await window.nexusAPI.Menu.popup({ items: menu.items });
  switch (sessionTabCommandFor(menu, commandId)) {
    case "duplicate":
      void duplicateSession(tabId);
      break;
    case "reconnect":
      void reconnectSession(tabId, { confirm: true });
      break;
    case "close":
      void closeTabs([tabId]);
      break;
    case "closeOthers":
      void closeOtherTabs(tabId);
      break;
    case "closeRight":
      void closeTabsToTheRight(tabId);
      break;
    case "newWindow":
      void popOutSession(tabId);
      break;
  }
}

const SessionTab = React.memo(function SessionTab({ sessionId, active }: { sessionId: string; active: boolean }) {
  const session = getSession(sessionId);
  const toolId = parseToolTab(sessionId);
  const ToolIcon = toolId ? TOOL_ICONS[toolId] : null;
  const label = toolId ? TOOL_INFO[toolId].name : (session?.name ?? sessionId);
  /** Where a dragged tab would land relative to this one. */
  const [dropSide, setDropSide] = React.useState<"before" | "after" | null>(null);

  function sideOf(e: React.DragEvent): "before" | "after" {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX > rect.left + rect.width / 2 ? "after" : "before";
  }

  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(TAB_DRAG_TYPE, sessionId);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const side = sideOf(e);
        if (side !== dropSide) setDropSide(side);
      }}
      onDragLeave={() => setDropSide(null)}
      onDrop={(e) => {
        setDropSide(null);
        const dragged = e.dataTransfer.getData(TAB_DRAG_TYPE);
        if (!dragged) return;
        e.preventDefault();
        const to = dropIndex(getOpenSessions().order, dragged, sessionId, sideOf(e) === "after");
        if (to >= 0) moveOpenSession(dragged, to);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) void closeTabs([sessionId]);
      }}
      onContextMenu={(e) => void showTabMenu(e, sessionId)}
      className={cn(
        "group relative flex items-center max-w-[220px]",
        TAB_LOOK,
        active ? TAB_ACTIVE : TAB_INACTIVE,
        dropSide === "before" && "shadow-[inset_2px_0_0_var(--color-accent)]",
        dropSide === "after" && "shadow-[inset_-2px_0_0_var(--color-accent)]",
      )}
    >
      <button
        type="button"
        role="tab"
        data-strip-tab={sessionId}
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        onClick={() => setActiveView(sessionId)}
        onKeyDown={(e) => onStripKeyDown(e, sessionId)}
        className="flex min-w-0 items-center gap-2 h-full pl-2.5 pr-1 text-xs rounded-medium outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus"
      >
        {ToolIcon ? (
          <ToolIcon className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <SessionDot sessionId={sessionId} className="size-1.5" />
        )}
        <span className="truncate">{label}</span>
        {session && <ProtocolBadge protocol={session.protocol} size="small" hideIcon />}
      </button>
      <button
        type="button"
        tabIndex={active ? 0 : -1}
        aria-label={`Close ${label}`}
        title={`Close ${label}`}
        onClick={() => void closeTabs([sessionId])}
        className="mr-1.5 flex size-4 shrink-0 items-center justify-center rounded opacity-0 outline-none transition-opacity hover:bg-control group-hover:opacity-70 hover:!opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-focus"
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
});

/**
 * One open tab's content, shown only while active. Subscribes to "am I
 * active" itself, so a tab switch re-renders two of these (the old and new
 * tab) and nothing below them: WorkspaceView and ToolView are memoised.
 */
const TabContent = React.memo(function TabContent({ tabId }: { tabId: string }) {
  const active = useIsActiveSession(tabId);
  const toolId = parseToolTab(tabId);
  return (
    <div className={cn("absolute inset-0", toolId && "panel", !active && "hidden")}>
      {toolId ? <ToolView id={toolId} isVisible={active} /> : <WorkspaceView sessionId={tabId} canPopOut />}
    </div>
  );
});

function SidebarContent({ view }: { view: SidebarView }) {
  switch (view) {
    case "sessions":
      return <SessionsSidebar />;
    case "files":
      return null; // rendered separately in AppShell; see the aside below
    case "tunnels":
      return <TunnelsSidebar />;
    case "tools":
      return <ToolsSidebar />;
    case "servers":
      return <ServersSidebar />;
  }
}

/**
 * One switch for Broadcast across every open terminal (terminals can still
 * join or leave one at a time from their own toolbar). Warns the first time
 * per app run unless Settings › Sessions turns the warning off.
 */
function BroadcastSwitch() {
  const broadcasting = useBroadcastGroup().size;
  const live = useLiveTerminalCount();
  const [confirming, setConfirming] = React.useState(false);
  const on = broadcasting > 0;

  function toggle() {
    if (!on && shouldWarnBeforeBroadcast() && getPreferences().sessions.warnBeforeMultiExec) {
      setConfirming(true);
      return;
    }
    toggleAllBroadcasting();
  }

  return (
    <>
      <Button
        variant={on ? "filled" : "transparent"}
        size="small"
        className={cn(
          "gap-1.5",
          on ? "bg-support-yellow/20 hover:bg-support-yellow/30 text-primary" : "toolbar-control",
        )}
        aria-pressed={on}
        disabled={!on && live < 2}
        title={
          on
            ? "Stop broadcasting input"
            : live < 2
              ? "Open two or more terminals first"
              : "Broadcast input: send typing to every open terminal"
        }
        onClick={toggle}
      >
        <RadioIcon className={cn("size-3.5", on && "text-support-yellow")} aria-hidden="true" />
        {on ? `Broadcast · ${broadcasting}` : "Broadcast"}
      </Button>
      <AlertDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Broadcast input to all ${live} terminals?`}
        description="Everything you type in any of them goes to all of them, including terminals on different servers. Check which servers are open before running anything destructive."
        confirmLabel="Broadcast"
        onConfirm={() => {
          acknowledgeBroadcastWarning();
          toggleAllBroadcasting();
        }}
      />
    </>
  );
}

export function AppShell() {
  // Only the shortcuts shown here: other preference changes don't re-render the shell.
  const paletteShortcut = usePreferences((p) => p.shortcuts.palette);
  const newLocalShellShortcut = usePreferences((p) => p.shortcuts.newLocalShell);
  const newSessionShortcut = usePreferences((p) => p.shortcuts.newSession);
  const order = useOpenSessionOrder();
  const active = useActiveView();

  // Keep the active tab in view when it changes, and when the window or sidebar makes the strip narrower.
  const tabStripRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const reveal = () =>
      strip
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.closest('[role="tablist"] > *')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [active]);
  useTransferListingRefresh();
  const [sidebarView, setSidebarView] = usePersistedState<SidebarView>("shell:sidebar-view", "sessions");
  const [sidebarCollapsed, setSidebarCollapsed] = usePersistedState("shell:sidebar-collapsed", false);
  // The file browser and the server forms need more room than the lists.
  const sidebarSize = sidebarView === "files" || sidebarView === "servers" ? "sidebarWide" : "sidebar";
  const sidebarWidth = usePanelSize(sidebarSize);

  function showSidebar(view: SidebarView) {
    setSidebarView(view);
    setSidebarCollapsed(false);
  }

  function selectSidebarView(view: SidebarView) {
    if (view === sidebarView && !sidebarCollapsed) setSidebarCollapsed(true);
    else showSidebar(view);
  }

  /** Menu actions for this window. Reads current state when called, so it never acts on a stale tab. */
  const handleMenuAction = useStableCallback((action: string) => {
    const tabs = stripTabs(getOpenSessions().order);
    const current = getOpenSessions().active;
    const sessionId = activeSessionId();

    const selectNumber = parseSelectTabAction(action);
    if (selectNumber !== null) {
      const target = tabByNumber(tabs, selectNumber);
      if (target) setActiveView(target);
      return;
    }
    const sidebar = parseSidebarAction(action);
    if (sidebar !== null) {
      if ((SIDEBAR_VIEWS as readonly string[]).includes(sidebar)) showSidebar(sidebar as SidebarView);
      return;
    }

    switch (action) {
      case MENU_ACTIONS.newConnection:
        openNewConnection();
        break;
      case MENU_ACTIONS.newLocalShell:
        void openLocalShell();
        break;
      case MENU_ACTIONS.splitRight:
      case MENU_ACTIONS.splitDown:
        dispatchSplit(action);
        break;
      case MENU_ACTIONS.closeTab:
        if (current !== CONNECTIONS_TAB) void closeTabs([current]);
        break;
      case MENU_ACTIONS.nextTab:
        setActiveView(adjacentTab(tabs, current, 1));
        break;
      case MENU_ACTIONS.previousTab:
        setActiveView(adjacentTab(tabs, current, -1));
        break;
      case MENU_ACTIONS.toggleSidebar:
        setSidebarCollapsed(!sidebarCollapsed);
        break;
      case MENU_ACTIONS.zoomIn:
      case MENU_ACTIONS.zoomOut:
      case MENU_ACTIONS.zoomReset:
        applyTerminalZoom(action);
        break;
      case MENU_ACTIONS.reconnect:
        if (sessionId) void reconnectSession(sessionId, { confirm: true });
        break;
      case MENU_ACTIONS.disconnect:
        if (sessionId) void disconnectSession(sessionId);
        break;
      case MENU_ACTIONS.duplicateSession:
        if (sessionId) void duplicateSession(sessionId);
        break;
    }
  });

  React.useEffect(
    () =>
      window.nexusAPI.ipc.on("menu:action", (_event, action) => {
        // Fan every action out as a DOM event so feature code can react without its own IPC listener.
        window.dispatchEvent(
          new CustomEvent<MenuActionEventDetail>(MENU_ACTION_EVENT, { detail: { action: String(action) } }),
        );
        handleMenuAction(String(action));
      }),
    [handleMenuAction],
  );

  return (
    <div className="h-full flex flex-col bg-shell" data-vibrant-sidebar="">
      {/* Title bar. pl-20 clears the inset macOS traffic lights (trafficLightPosition x:16 in main/index.ts). */}
      <header className="drag-region flex items-center gap-3 pl-20 pr-2 py-1.5 shrink-0">
        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT))}
          className="toolbar-control no-drag flex flex-1 max-w-md items-center gap-2 h-7 px-2.5 text-xs text-secondary hover:bg-control"
        >
          <SearchIcon className="size-3.5" aria-hidden="true" />
          <span className="flex-1 text-left truncate">Search connections and commands</span>
          <kbd className="rounded border border-separator px-1.5 font-sans text-[10px]">
            {formatAccelerator(paletteShortcut)}
          </kbd>
        </button>
        <div className="flex-1" />
        <div className="no-drag flex items-center gap-1 shrink-0">
          <BroadcastSwitch />
          <Button
            variant="accent"
            size="small"
            className="gap-1.5 rounded-[6px]"
            onClick={openNewConnection}
            title={newSessionShortcut ? `New session (${formatAccelerator(newSessionShortcut)})` : "New session"}
          >
            <PlusIcon className="size-3.5" />
            New session
          </Button>
          <ThemeToggleButton className="toolbar-control" />
          <Button
            variant="transparent"
            size="small"
            iconOnly
            onClick={() => void window.nexusAPI.ipc.invoke("window:openSettings")}
            aria-label="Open settings"
            className="toolbar-control"
          >
            <SettingsIcon className="size-3.5" />
          </Button>
        </div>
      </header>

      <TrafficLightInsetContext.Provider value={false}>
        <div className="flex-1 min-h-0 flex pr-1.5">
          <IconRail view={sidebarView} collapsed={sidebarCollapsed} onSelect={selectSidebarView} />

          {/* Everything right of the rail: sidebar and tabs, then the transfers dock, then the status bar. */}
          <div className="flex-1 min-w-0 flex flex-col">
            {/* Taller while the session shows files, and again with a terminal under them; WorkspaceView marks that. */}
            <div className="flex-1 min-h-64 has-data-[columns=alone]:min-h-80.5 has-data-[columns=stacked]:min-h-92 flex">
              {/* Hidden rather than unmounted when collapsed: the Files view's slot hosts each
                  file session's browser (portalled from WorkspaceView), which would otherwise
                  lose its folder every time the sidebar closes. */}
              <aside
                aria-label={SIDEBAR_VIEW_LABEL[sidebarView]}
                data-focus-outline=""
                className={cn("panel min-w-48 flex flex-col min-h-0", sidebarCollapsed && "hidden")}
                style={{ flex: `0 0 min(${sidebarWidth}px, 45%)` }}
              >
                <h2 className="flex h-8 shrink-0 items-center px-3 text-xs font-semibold text-secondary">
                  {SIDEBAR_VIEW_LABEL[sidebarView]}
                </h2>
                {sidebarView !== "files" && (
                  <div className="flex-1 min-h-0 overflow-y-auto">
                    <SidebarContent view={sidebarView} />
                  </div>
                )}
                <div className={cn("flex-1 min-h-0 flex flex-col", sidebarView !== "files" && "hidden")}>
                  <FilesSidebar />
                  <div ref={setFilesSidebarSlot} className="flex-1 min-h-0" />
                </div>
              </aside>
              {!sidebarCollapsed && (
                <ResizeHandle
                  between="column"
                  label="Resize sidebar"
                  sizes="before"
                  value={sidebarWidth}
                  onResize={(px) => setPanelSize(sidebarSize, Math.min(480, Math.max(192, px)))}
                  onReset={() => resetPanelSize(sidebarSize)}
                />
              )}

              <main className="flex-1 min-w-0 flex flex-col">
                <div ref={tabStripRef} className="flex items-center gap-1 pb-1 overflow-x-auto shrink-0">
                  <div role="tablist" aria-label="Open sessions" className="flex items-center gap-1 min-w-0">
                    <button
                      type="button"
                      role="tab"
                      data-strip-tab={CONNECTIONS_TAB}
                      aria-selected={active === CONNECTIONS_TAB}
                      tabIndex={active === CONNECTIONS_TAB ? 0 : -1}
                      onClick={() => setActiveView(CONNECTIONS_TAB)}
                      onKeyDown={(e) => onStripKeyDown(e, CONNECTIONS_TAB)}
                      className={cn(
                        "flex items-center gap-1.5 px-2.5 text-xs font-medium",
                        TAB_LOOK,
                        "outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus",
                        active === CONNECTIONS_TAB ? TAB_ACTIVE : TAB_INACTIVE,
                      )}
                    >
                      <LayoutGridIcon className="size-3.5" aria-hidden="true" />
                      Connections
                    </button>
                    {order.map((sessionId) => (
                      <SessionTab key={getTabKey(sessionId)} sessionId={sessionId} active={active === sessionId} />
                    ))}
                  </div>
                  <button
                    type="button"
                    aria-label="New local shell"
                    title={`New local shell (${formatAccelerator(newLocalShellShortcut)})`}
                    onClick={() => void openLocalShell()}
                    className={cn(STRIP_BUTTON, focusRing)}
                  >
                    <SquareTerminalIcon className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="New session"
                    title={
                      newSessionShortcut ? `New session (${formatAccelerator(newSessionShortcut)})` : "New session"
                    }
                    onClick={openNewConnection}
                    className={cn(STRIP_BUTTON, focusRing)}
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                </div>

                <div className="flex-1 min-h-0 relative">
                  <div className={cn("panel absolute inset-0", active !== CONNECTIONS_TAB && "hidden")}>
                    <ConnectionManagerView />
                  </div>
                  {order.map((tabId) => (
                    <TabContent key={getTabKey(tabId)} tabId={tabId} />
                  ))}
                </div>
              </main>
            </div>
            <div ref={setTransfersDockSlot} className="contents" />
            <StatusBar />
          </div>
        </div>
      </TrafficLightInsetContext.Provider>

      <CommandPalette />
      <SessionPromptsHost />
    </div>
  );
}
