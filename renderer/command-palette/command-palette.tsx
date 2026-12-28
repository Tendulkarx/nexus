import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "cmdk";
import {
  ServerIcon,
  PlusIcon,
  FolderPlusIcon,
  SettingsIcon,
  SunMoonIcon,
  LogOutIcon,
  Loader2Icon,
  HistoryIcon,
  ArrowRightLeftIcon,
  PlugIcon,
  PlugZapIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { getPreferences } from "@renderer/lib/preferences";
import { useNativeOverlay } from "@renderer/lib/native-overlay-store";
import { eventMatches } from "@shared/shortcuts";
import { getSession } from "@renderer/lib/sessions";
import { setActiveView, useOpenSessions } from "@renderer/lib/open-sessions-store";
import { closeTabs } from "@renderer/lib/session-actions";
import { NEW_CONNECTION_EVENT, NEW_FOLDER_EVENT, OPEN_PALETTE_EVENT } from "@renderer/lib/menu-events";
import { toggleTheme } from "@renderer/lib/theme-actions";
import { openLocalShell } from "@renderer/lib/local-shell";
import { openTool, parseToolTab, TOOL_IDS, TOOL_INFO } from "@renderer/tools/tool-tabs";
import { TOOL_ICONS } from "@renderer/tools/tool-view";
import { Badge, Dialog, ProtocolBadge, ProtocolIcon, Text, ToastNotices } from "@renderer/lib/ui";
import type { ActivityLogEntry, ActivityLogEventType } from "@shared/ipc-contract";
import { protocolLabel } from "@shared/protocols";
import { useConnect } from "@renderer/connection-manager/use-connect";

function ToolIcon({ id }: { id: keyof typeof TOOL_ICONS }) {
  const Icon = TOOL_ICONS[id];
  return <Icon className="size-3.5 shrink-0" />;
}

const itemClassName =
  "flex items-center gap-2 rounded-medium px-2.5 py-2 text-sm text-secondary cursor-default select-none " +
  "data-[selected=true]:bg-control data-[selected=true]:text-primary " +
  "data-[disabled=true]:opacity-50 data-[disabled=true]:pointer-events-none";

const groupClassName =
  "[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs " +
  "[&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wide " +
  "[&_[cmdk-group-heading]]:text-tertiary";

const ACTIVITY_ICONS: Record<ActivityLogEventType, React.ComponentType<{ className?: string }>> = {
  connect: PlugIcon,
  disconnect: PlugZapIcon,
  "transfer-done": ArrowRightLeftIcon,
  "transfer-error": ArrowRightLeftIcon,
  "sync-done": RefreshCwIcon,
};

function ActivityLogDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const activityQuery = useQuery({
    queryKey: ["activityLog"],
    queryFn: () => ipc.activityLog.list(),
    enabled: open,
  });

  const entries = activityQuery.data?.entries ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Activity Log"
      description="Connections, transfers and syncs, newest first."
      size="medium"
    >
      <div className="flex flex-col divide-y divide-separator">
        {entries.length === 0 && (
          <div className="px-4 py-8 text-center">
            <Text color="tertiary">{activityQuery.isLoading ? "Loading…" : "No activity recorded yet."}</Text>
          </div>
        )}
        {entries.map((entry: ActivityLogEntry) => {
          const Icon = ACTIVITY_ICONS[entry.type] ?? HistoryIcon;
          return (
            <div key={entry.id} className="flex items-start gap-2.5 px-4 py-2.5">
              <Icon
                className={`size-3.5 shrink-0 mt-0.5 ${entry.type === "transfer-error" ? "text-destructive" : "text-tertiary"}`}
              />
              <div className="min-w-0 flex-1 select-text">
                <Text>{entry.message}</Text>
                {entry.detail && (
                  <Text color="tertiary" variant="small">
                    {entry.detail}
                  </Text>
                )}
              </div>
              <Text color="tertiary" variant="small" className="shrink-0 whitespace-nowrap">
                {new Date(entry.timestamp).toLocaleString()}
              </Text>
            </div>
          );
        })}
      </div>
    </Dialog>
  );
}

export function CommandPalette() {
  const [open, setOpen] = React.useState(false);
  const { connect, isConnecting } = useConnect();
  const [showActivityLog, setShowActivityLog] = React.useState(false);
  useNativeOverlay(open); // hides the native Remote Desktop view, which would otherwise cover the palette

  const { order, active } = useOpenSessions();

  const connectionsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => ipc.connections.list(),
    enabled: open,
    staleTime: 30_000,
  });

  React.useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // Settings › Keyboard Shortcuts; capture phase so a focused terminal doesn't swallow it.
      if (!eventMatches(e, getPreferences().shortcuts.palette)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((prev) => !prev);
    }
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  React.useEffect(() => {
    const handler = () => setOpen(true);
    window.addEventListener(OPEN_PALETTE_EVENT, handler);
    return () => window.removeEventListener(OPEN_PALETTE_EVENT, handler);
  }, []);

  const profiles = connectionsQuery.data?.profiles ?? [];

  async function disconnectActiveSession() {
    if (active === "connections" || parseToolTab(active)) return;
    // Close the palette first so the "Close this session?" confirmation isn't stacked under it.
    setOpen(false);
    // Same path as closing the tab: asks first (Settings › Sessions), then disconnects and cleans up.
    await closeTabs([active]);
  }

  return (
    <>
      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        label="Command Palette"
        loop
        className="flex max-h-[calc(100dvh-7rem)] flex-col"
        overlayClassName="fixed inset-0 z-50 bg-black/40"
        contentClassName="fixed left-1/2 top-24 z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 rounded-card border border-field bg-popover shadow-xl outline-none overflow-hidden"
      >
        <CommandInput
          autoFocus
          placeholder="Search connections, sessions, actions..."
          className="w-full shrink-0 border-b border-separator bg-transparent px-3.5 py-3 text-sm text-primary outline-none placeholder:text-tertiary"
        />
        <ToastNotices className="border-t-0 border-b" />
        <CommandList className="max-h-96 min-h-0 overflow-y-auto p-1.5">
          <CommandEmpty className="py-8 text-center text-sm text-tertiary">No results found.</CommandEmpty>

          {order.length > 0 && (
            <CommandGroup heading="Open Tabs" className={groupClassName}>
              {order.map((sessionId) => {
                const session = getSession(sessionId);
                const toolId = parseToolTab(sessionId);
                const label = toolId ? TOOL_INFO[toolId].name : (session?.name ?? sessionId);
                return (
                  <CommandItem
                    key={sessionId}
                    value={`${label} ${toolId ? "tool" : "session"}`}
                    className={itemClassName}
                    onSelect={() => {
                      setActiveView(sessionId);
                      setOpen(false);
                    }}
                  >
                    {toolId ? (
                      <ToolIcon id={toolId} />
                    ) : session ? (
                      <ProtocolIcon protocol={session.protocol} />
                    ) : (
                      <ServerIcon className="size-3.5 shrink-0" />
                    )}
                    <span className="flex-1 min-w-0 truncate">{label}</span>
                    {active === sessionId && (
                      <Badge color="secondary" size="small">
                        Current
                      </Badge>
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          )}

          <CommandGroup heading="Connections" className={groupClassName}>
            {profiles.map((profile) => (
              <CommandItem
                key={profile.id}
                value={`${profile.name} ${profile.host} ${protocolLabel(profile.protocol)} ${profile.id}`}
                className={itemClassName}
                disabled={isConnecting(profile.id)}
                onSelect={() => {
                  // Close first: a password prompt, if one is needed, opens in the main window's Connections view.
                  setOpen(false);
                  void connect(profile);
                }}
              >
                <ProtocolIcon protocol={profile.protocol} />
                <span className="min-w-0 truncate">{profile.name}</span>
                <span className="min-w-0 truncate text-xs text-tertiary">{profile.host}</span>
                <span className="flex-1" />
                {isConnecting(profile.id) ? (
                  <Loader2Icon className="size-3.5 shrink-0 animate-spin" aria-label="Connecting" />
                ) : (
                  <ProtocolBadge protocol={profile.protocol} size="small" hideIcon />
                )}
              </CommandItem>
            ))}
          </CommandGroup>

          <CommandSeparator className="my-1 h-px bg-separator" />

          <CommandGroup heading="Tools" className={groupClassName}>
            {TOOL_IDS.map((id) => {
              const Icon = TOOL_ICONS[id];
              return (
                <CommandItem
                  key={id}
                  value={`${TOOL_INFO[id].name} tool ${TOOL_INFO[id].description}`}
                  className={itemClassName}
                  onSelect={() => {
                    openTool(id);
                    setOpen(false);
                  }}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span className="flex-1 min-w-0 truncate">{TOOL_INFO[id].name}</span>
                  <span className="text-xs text-tertiary truncate">{TOOL_INFO[id].description}</span>
                </CommandItem>
              );
            })}
          </CommandGroup>

          <CommandSeparator className="my-1 h-px bg-separator" />

          <CommandGroup heading="Actions" className={groupClassName}>
            <CommandItem
              value="New Local Shell"
              className={itemClassName}
              onSelect={() => {
                setOpen(false);
                void openLocalShell();
              }}
            >
              <SquareTerminalIcon className="size-3.5 shrink-0" />
              New Local Shell
            </CommandItem>
            <CommandItem
              value="New Connection"
              className={itemClassName}
              onSelect={() => {
                setActiveView("connections");
                window.dispatchEvent(new CustomEvent(NEW_CONNECTION_EVENT));
                setOpen(false);
              }}
            >
              <PlusIcon className="size-3.5 shrink-0" />
              New Connection
            </CommandItem>
            <CommandItem
              value="New Folder"
              className={itemClassName}
              onSelect={() => {
                setActiveView("connections");
                window.dispatchEvent(new CustomEvent(NEW_FOLDER_EVENT));
                setOpen(false);
              }}
            >
              <FolderPlusIcon className="size-3.5 shrink-0" />
              New Folder
            </CommandItem>
            <CommandItem
              value="Open Settings"
              className={itemClassName}
              onSelect={() => {
                void window.nexusAPI.ipc.invoke("window:openSettings");
                setOpen(false);
              }}
            >
              <SettingsIcon className="size-3.5 shrink-0" />
              Open Settings
            </CommandItem>
            <CommandItem
              value="Change Appearance Toggle Theme Dark Light System"
              className={itemClassName}
              onSelect={() => {
                void toggleTheme();
                setOpen(false);
              }}
            >
              <SunMoonIcon className="size-3.5 shrink-0" />
              <span className="flex-1">Change Appearance</span>
              <span className="text-xs text-tertiary">System → Light → Dark</span>
            </CommandItem>
            <CommandItem
              value="View Activity Log"
              className={itemClassName}
              onSelect={() => {
                setShowActivityLog(true);
                setOpen(false);
              }}
            >
              <HistoryIcon className="size-3.5 shrink-0" />
              View Activity Log
            </CommandItem>
            {active !== "connections" && (
              <CommandItem
                value="Disconnect Current Session"
                className={itemClassName}
                onSelect={() => void disconnectActiveSession()}
              >
                <LogOutIcon className="size-3.5 shrink-0" />
                Disconnect Current Session
              </CommandItem>
            )}
          </CommandGroup>
        </CommandList>
      </CommandDialog>

      <ActivityLogDialog open={showActivityLog} onOpenChange={setShowActivityLog} />
    </>
  );
}
