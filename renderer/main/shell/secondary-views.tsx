/**
 * Sidebar views other than Sessions. Tunnels shows the active SSH session's
 * forwards and its connection's saved tunnels (or, with no SSH session
 * active, lets you pick a connection to manage its saved tunnels); Files
 * falls back to a note when no file session is active; Tools opens tool
 * tabs. Servers lives in servers-sidebar.tsx.
 */
import * as React from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, focusRing } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import { isSshBased } from "@shared/protocols";
import { PortForwardPanel } from "@renderer/workspace/port-forwards/port-forward-panel";
import { getSession } from "@renderer/lib/sessions";
import { useOpenSessions } from "@renderer/lib/open-sessions-store";
import type { SessionInfo } from "@shared/ipc-contract";
import { openTool, parseToolTab, TOOL_IDS, TOOL_INFO } from "@renderer/tools/tool-tabs";
import { TOOL_ICONS } from "@renderer/tools/tool-view";

function useActiveSession(): SessionInfo | undefined {
  const { active } = useOpenSessions();
  return active === "connections" ? undefined : getSession(active);
}

function Note({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="px-3 py-2 text-xs leading-5 text-secondary">
      <p className="mb-1 text-sm font-medium text-primary">{title}</p>
      {children}
    </div>
  );
}

/** With no SSH session active: choose a connection and manage its saved tunnels. */
function SavedTunnelsPicker() {
  const connectionsQuery = useQuery({ queryKey: ["connections"], queryFn: () => ipc.connections.list() });
  const sshProfiles = (connectionsQuery.data?.profiles ?? []).filter(
    (p) => isSshBased(p.protocol) && p.protocol !== "mosh",
  );
  const [profileId, setProfileId] = React.useState<string | null>(null);
  const selected = sshProfiles.find((p) => p.id === profileId)?.id ?? null;
  return (
    <div className="h-full flex flex-col min-h-0">
      <Note title="No SSH session selected">
        Open an SSH or SFTP session to start local, remote or SOCKS forwards through it. Tunnels saved on a connection
        start when it connects.
      </Note>
      {sshProfiles.length > 0 && (
        <div className="px-3 pb-2">
          <Select value={selected ?? undefined} onValueChange={setProfileId}>
            <SelectTrigger size="small" className="w-full" aria-label="Connection whose saved tunnels to show">
              <SelectValue placeholder="Saved tunnels for…" />
            </SelectTrigger>
            <SelectContent>
              {sshProfiles.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {selected && (
        <div className="flex-1 min-h-0 border-t border-separator">
          <PortForwardPanel profileId={selected} />
        </div>
      )}
    </div>
  );
}

export function TunnelsSidebar() {
  const session = useActiveSession();
  // Same condition WorkspaceView uses for its forwards panel: only SSH-backed file sessions can forward.
  if (!session || session.kind !== "file" || !session.supportsTerminal) return <SavedTunnelsPicker />;
  return <PortForwardPanel key={session.sessionId} sessionId={session.sessionId} />;
}

/**
 * Fallback for the Files view. When the active tab is a file session, its
 * WorkspaceView portals a live remote browser into the slot below this in
 * AppShell, and this renders nothing.
 */
export function FilesSidebar() {
  const session = useActiveSession();
  if (session?.kind === "file") return null;
  return <Note title="No file session selected">Open an SFTP, SSH or FTP session tab to browse its files here.</Note>;
}

export function ToolsSidebar() {
  const { active } = useOpenSessions();
  const activeTool = parseToolTab(active);
  return (
    <div className="flex flex-col gap-1 px-1.5 pb-2">
      {TOOL_IDS.map((id) => {
        const Icon = TOOL_ICONS[id];
        return (
          <button
            key={id}
            type="button"
            onClick={() => openTool(id)}
            aria-current={activeTool === id ? "page" : undefined}
            data-selected={activeTool === id}
            className={cn(
              "selectable-row relative flex items-start gap-2.5 rounded-medium px-2 py-2 text-left",
              focusRing,
            )}
          >
            <Icon className="mt-0.5 size-4 shrink-0 text-secondary" aria-hidden="true" />
            <span className="flex flex-col">
              <span className="text-sm text-primary">{TOOL_INFO[id].name}</span>
              <span className="text-xs text-secondary">{TOOL_INFO[id].description}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
