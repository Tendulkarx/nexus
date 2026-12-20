/**
 * Terminal tabs within one session, each split into up to four panes (see
 * terminal-layout.ts). Every pane is its own shell. Tabs and panes are
 * local-only ids (terminal:open itself is async and creates the real backend
 * terminal) and stay mounted, so switching tabs never kills a shell.
 *
 * Split with the buttons on the tab bar, a pane's right-click menu, or File ›
 * Split Right / Split Down (⌘D / ⇧⌘D), which arrive as SPLIT_TERMINAL_EVENT
 * and are handled only by the visible TerminalTabs of the active session tab.
 *
 * The focused pane shows its actions (Broadcast, macro, snippets, reset) in
 * this tab bar through a portal slot; a lone pane has no header of its own.
 */
import * as React from "react";
import { Columns2Icon, PlusIcon, Rows2Icon, XIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { Button, PanelGroup, Panel } from "@renderer/lib/ui";
import { useIsSessionFrontmost } from "@renderer/lib/open-sessions-store";
import { SPLIT_TERMINAL_EVENT, type SplitTerminalEventDetail } from "@renderer/lib/menu-events";
import { confirmLiveClose } from "@renderer/lib/session-prompts";
import { closeTerminalPrompt } from "@renderer/lib/close-confirmation";
import { isSessionLive } from "@renderer/lib/session-status";
import { otherTabs, rovingTarget } from "@renderer/lib/tab-navigation";
import { TerminalPane } from "./terminal-pane";
import { canSplit, closePane, singlePane, splitPane, type SplitDirection, type TabLayout } from "./terminal-layout";
import type { SessionInfo } from "@shared/ipc-contract";
import { usePreferences } from "@renderer/lib/preferences";
import { formatAccelerator } from "@shared/shortcuts";

interface TerminalTabsProps {
  session: SessionInfo;
  isVisible: boolean;
}

interface TerminalTab {
  id: string;
  label: string;
  layout: TabLayout;
}

let nextTabNumber = 1;

function newTab(): TerminalTab {
  return { id: crypto.randomUUID(), label: `Terminal ${nextTabNumber++}`, layout: singlePane(crypto.randomUUID()) };
}

const CMD_NEW = 1;
const CMD_CLOSE = 2;
const CMD_CLOSE_OTHERS = 3;

/** Memoised: WorkspaceView re-renders (view switches, status) don't reach the terminals unless their props change. */
export const TerminalTabs = React.memo(function TerminalTabs({ session, isVisible }: TerminalTabsProps) {
  const splitRight = usePreferences((p) => p.shortcuts.splitRight);
  const splitDown = usePreferences((p) => p.shortcuts.splitDown);
  const [tabs, setTabs] = React.useState<TerminalTab[]>(() => [newTab()]);
  const [activeId, setActiveId] = React.useState<string>(() => tabs[0].id);
  /** The latest tabs, for closes that finish after a confirmation dialog. */
  const tabsRef = React.useRef(tabs);
  tabsRef.current = tabs;
  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0];
  // In the main window only the active session tab takes ⌘D, and only its panes are really on screen.
  // A popped-out session window has no tab list (the session isn't in its store): this terminal is the only one.
  const sessionFrontmost = useIsSessionFrontmost(session.sessionId);
  const isFrontmost = isVisible && sessionFrontmost;
  const [toolbarSlot, setToolbarSlot] = React.useState<HTMLDivElement | null>(null);
  const tabButtons = React.useRef(new Map<string, HTMLButtonElement>());

  /** Panes with a running shell, reported by each pane, so closing one can ask first. */
  const livePanes = React.useRef(new Set<string>());
  const onLiveChange = React.useCallback((paneId: string, live: boolean) => {
    if (live) livePanes.current.add(paneId);
    else livePanes.current.delete(paneId);
  }, []);

  function liveShells(panes: readonly string[]): number {
    if (!isSessionLive(session.sessionId)) return 0;
    return panes.filter((p) => livePanes.current.has(p)).length;
  }

  function addTab() {
    const tab = newTab();
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  }

  /** Closes tabs now (never the last one); the nearest tab to the right, then the last, takes over. */
  function removeTabs(ids: readonly string[]) {
    const current = tabsRef.current;
    const remove = new Set(ids);
    const next = current.filter((t) => !remove.has(t.id));
    if (next.length === 0 || next.length === current.length) return;
    setTabs(next);
    setActiveId((active) => {
      if (!remove.has(active)) return active;
      const index = current.findIndex((t) => t.id === active);
      const after = current.slice(index + 1).find((t) => !remove.has(t.id));
      return (after ?? next[next.length - 1]).id;
    });
  }

  async function requestCloseTab(id: string) {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab || tabsRef.current.length <= 1) return;
    const shells = liveShells(tab.layout.panes);
    if (shells > 0 && !(await confirmLiveClose(closeTerminalPrompt({ kind: "tab", label: tab.label, shells })))) return;
    removeTabs([id]);
  }

  async function requestCloseOthers(id: string) {
    const ids = otherTabs(
      tabsRef.current.map((t) => t.id),
      id,
    );
    if (ids.length === 0) return;
    const shells = liveShells(tabsRef.current.filter((t) => ids.includes(t.id)).flatMap((t) => t.layout.panes));
    if (shells > 0 && !(await confirmLiveClose(closeTerminalPrompt({ kind: "tabs", count: ids.length, shells })))) {
      return;
    }
    removeTabs(ids);
    setActiveId(id);
  }

  const updateLayout = (tabId: string, change: (layout: TabLayout) => TabLayout | null) =>
    setTabs((prev) =>
      prev.flatMap((t) => {
        if (t.id !== tabId) return [t];
        const layout = change(t.layout);
        return layout ? [{ ...t, layout }] : [];
      }),
    );

  const split = React.useCallback(
    (direction: SplitDirection) => updateLayout(activeTab.id, (l) => splitPane(l, direction, crypto.randomUUID())),
    [activeTab.id],
  );

  /** Splits next to a given pane (from its right-click menu). */
  function splitAt(tabId: string, paneId: string, direction: SplitDirection) {
    updateLayout(tabId, (l) => splitPane({ ...l, active: paneId }, direction, crypto.randomUUID()));
  }

  async function requestClosePane(tabId: string, paneId: string) {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.layout.panes.length === 1) {
      await requestCloseTab(tabId);
      return;
    }
    if (liveShells([paneId]) > 0 && !(await confirmLiveClose(closeTerminalPrompt({ kind: "pane" })))) return;
    updateLayout(tabId, (l) => closePane(l, paneId));
  }

  function focusPane(tabId: string, paneId: string, layout: TabLayout) {
    if (layout.active !== paneId) updateLayout(tabId, (l) => ({ ...l, active: paneId }));
  }

  function selectTab(id: string, focus = false) {
    setActiveId(id);
    if (focus) tabButtons.current.get(id)?.focus();
  }

  function onTabKeyDown(e: React.KeyboardEvent, id: string) {
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      void requestCloseTab(id);
      return;
    }
    const target = rovingTarget(
      tabs.map((t) => t.id),
      id,
      e.key,
    );
    if (target === null) return;
    e.preventDefault();
    selectTab(target, true);
  }

  async function showTabMenu(e: React.MouseEvent, id: string) {
    e.preventDefault();
    const items = [
      { label: "New Terminal", commandId: CMD_NEW },
      ...(tabs.length > 1
        ? [
            { type: "separator" as const },
            { label: "Close Tab", commandId: CMD_CLOSE },
            { label: "Close Other Tabs", commandId: CMD_CLOSE_OTHERS },
          ]
        : []),
    ];
    const { commandId } = await window.nexusAPI.Menu.popup({ items });
    if (commandId === CMD_NEW) addTab();
    else if (commandId === CMD_CLOSE) void requestCloseTab(id);
    else if (commandId === CMD_CLOSE_OTHERS) void requestCloseOthers(id);
  }

  React.useEffect(() => {
    if (!isFrontmost) return;
    const handler = (e: Event) => split((e as CustomEvent<SplitTerminalEventDetail>).detail.direction);
    window.addEventListener(SPLIT_TERMINAL_EVENT, handler);
    return () => window.removeEventListener(SPLIT_TERMINAL_EVENT, handler);
  }, [isFrontmost, split]);

  return (
    <div className="terminal-surface h-full flex flex-col">
      <div className="flex items-center gap-1 px-2 pt-1 bg-[var(--bg-secondary)] border-b border-separator shrink-0 overflow-x-auto">
        <div role="tablist" aria-label="Terminals" className="flex items-center gap-1 min-w-0">
          {tabs.map((tab) => {
            const selected = activeId === tab.id;
            return (
              <div
                key={tab.id}
                className={cn(
                  "group flex items-center shrink-0 rounded-t-medium transition-colors",
                  selected ? "bg-[var(--bg)] text-primary" : "text-secondary hover:text-primary",
                )}
                onAuxClick={(e) => {
                  if (e.button === 1) void requestCloseTab(tab.id);
                }}
                onContextMenu={(e) => void showTabMenu(e, tab.id)}
              >
                <button
                  ref={(el) => {
                    if (el) tabButtons.current.set(tab.id, el);
                    else tabButtons.current.delete(tab.id);
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={(e) => onTabKeyDown(e, tab.id)}
                  className={cn(
                    "flex items-center gap-1.5 rounded-t-medium py-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent",
                    tabs.length > 1 ? "pl-2.5 pr-1" : "px-2.5",
                  )}
                >
                  <span className="truncate max-w-[100px]">{tab.label}</span>
                  {tab.layout.panes.length > 1 && (
                    <span className="text-[10px] text-tertiary" aria-label={`${tab.layout.panes.length} panes`}>
                      ×{tab.layout.panes.length}
                    </span>
                  )}
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    tabIndex={selected ? 0 : -1}
                    aria-label={`Close ${tab.label}`}
                    title={`Close ${tab.label}`}
                    onClick={() => void requestCloseTab(tab.id)}
                    className="mr-1 flex size-4 items-center justify-center rounded opacity-0 outline-none transition-opacity hover:bg-control-subtle group-hover:opacity-70 hover:!opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-accent"
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <Button variant="transparent" size="small" iconOnly onClick={addTab} aria-label="New terminal" className="size-6">
          <PlusIcon className="size-3.5 text-secondary" />
        </Button>
        <div className="ml-auto flex items-center gap-0.5 pl-2 pb-0.5">
          {/* The focused pane's own actions and status (portalled in by TerminalPane). */}
          <div ref={setToolbarSlot} className="flex items-center gap-0.5" />
          <span className="mx-1 h-4 w-px bg-separator" aria-hidden="true" />
          <Button
            variant="transparent"
            size="small"
            iconOnly
            className="size-6"
            disabled={!canSplit(activeTab.layout, "horizontal")}
            onClick={() => split("horizontal")}
            aria-label="Split right"
            title={`Split right (${formatAccelerator(splitRight)})`}
          >
            <Columns2Icon className="size-3.5 text-secondary" />
          </Button>
          <Button
            variant="transparent"
            size="small"
            iconOnly
            className="size-6"
            disabled={!canSplit(activeTab.layout, "vertical")}
            onClick={() => split("vertical")}
            aria-label="Split down"
            title={`Split down (${formatAccelerator(splitDown)})`}
          >
            <Rows2Icon className="size-3.5 text-secondary" />
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 relative">
        {tabs.map((tab) => {
          const multi = tab.layout.panes.length > 1;
          const tabSelected = activeId === tab.id;
          return (
            <div key={tab.id} className={cn("absolute inset-0", !tabSelected && "hidden")}>
              <PanelGroup direction={tab.layout.direction} className="h-full">
                {tab.layout.panes.map((paneId, order) => {
                  const isActivePane = tab.layout.active === paneId;
                  return (
                    <Panel key={paneId} id={paneId} order={order} minSize={120} className="min-h-0">
                      <div
                        className={cn(
                          "h-full",
                          multi && "border-t-2",
                          multi && (isActivePane ? "border-accent" : "border-transparent"),
                        )}
                        onMouseDown={() => focusPane(tab.id, paneId, tab.layout)}
                        onFocusCapture={() => focusPane(tab.id, paneId, tab.layout)}
                      >
                        <TerminalPane
                          session={session}
                          paneId={paneId}
                          isVisible={isFrontmost && tabSelected}
                          isActivePane={isActivePane}
                          showHeader={multi}
                          toolbarSlot={tabSelected && isActivePane ? toolbarSlot : null}
                          closeLabel={multi ? "Close Pane" : tabs.length > 1 ? "Close Tab" : null}
                          onClose={() => void requestClosePane(tab.id, paneId)}
                          canSplitRight={canSplit(tab.layout, "horizontal")}
                          canSplitDown={canSplit(tab.layout, "vertical")}
                          onSplit={(direction) => splitAt(tab.id, paneId, direction)}
                          onLiveChange={onLiveChange}
                        />
                      </div>
                    </Panel>
                  );
                })}
              </PanelGroup>
            </div>
          );
        })}
      </div>
    </div>
  );
});
