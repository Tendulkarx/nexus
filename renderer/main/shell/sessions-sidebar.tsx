/**
 * Sessions view of the shell sidebar: saved connections grouped by folder.
 * Clicking a profile with an open session switches to its tab; otherwise it
 * asks ConnectionManagerView (always mounted by AppShell) to connect it, so
 * the password prompt and error handling stay in one place.
 */
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  PlusIcon,
  ChevronRightIcon,
  LayoutGridIcon,
  SquareTerminalIcon,
  RotateCwIcon,
  BookmarkIcon,
  Trash2Icon,
} from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { AlertDialog, Button, Dialog, Input, ProtocolBadge, focusRing, toast } from "@renderer/lib/ui";
import { errorMessage } from "@shared/error-message";
import { ipc } from "@renderer/lib/ipc";
import { openLocalShell } from "@renderer/lib/local-shell";
import { getSession } from "@renderer/lib/sessions";
import { getOpenSessions, useOpenSessions, setActiveView } from "@renderer/lib/open-sessions-store";
import { isSessionLive } from "@renderer/lib/session-status";
import { NEW_CONNECTION_EVENT, CONNECT_PROFILE_EVENT, type ConnectProfileEventDetail } from "@renderer/lib/menu-events";
import { groupProfiles } from "./group-profiles";
import { SessionDot } from "./session-dot";
import { usePreferences } from "@renderer/lib/preferences";
import { formatAccelerator } from "@shared/shortcuts";
import { connectProfile as connectSavedProfile } from "@renderer/connection-manager/connect-store";
import {
  freshTerminalTabs,
  matchWorkspaceSessions,
  makeWorkspaceEntries,
  setSavedPanelLayout,
  setSavedTerminalTabs,
  workspaceSessionMatchesProfile,
} from "@renderer/lib/saved-workspaces";
import type { SavedWorkspace, SessionInfo } from "@shared/ipc-contract";

function connectProfile(profileId: string) {
  window.dispatchEvent(new CustomEvent<ConnectProfileEventDetail>(CONNECT_PROFILE_EVENT, { detail: { profileId } }));
}

function newConnection() {
  setActiveView("connections");
  window.dispatchEvent(new CustomEvent(NEW_CONNECTION_EVENT));
}

export function SessionsSidebar() {
  const [filter, setFilter] = React.useState("");
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(new Set());
  const [saveOpen, setSaveOpen] = React.useState(false);
  const [workspaceName, setWorkspaceName] = React.useState("");
  const [deleteWorkspaceId, setDeleteWorkspaceId] = React.useState<string | null>(null);
  const [workspaceChoice, setWorkspaceChoice] = React.useState<SavedWorkspace | null>(null);
  const openingWorkspace = React.useRef(false);
  const { order, active } = useOpenSessions();
  const connectionsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => ipc.connections.list(),
  });
  const workspacesQuery = useQuery({
    queryKey: ["saved-workspaces"],
    queryFn: () => ipc.workspaces.list(),
  });

  const { profiles = [], folders = [] } = connectionsQuery.data ?? {};
  const groups = groupProfiles(profiles, folders, filter);

  // profileId → the first open sessionId for it (a profile can be opened twice).
  const openByProfile = new Map<string, string>();
  for (const sessionId of order) {
    const profileId = getSession(sessionId)?.profileId;
    if (profileId && !openByProfile.has(profileId)) openByProfile.set(profileId, sessionId);
  }

  function toggleGroup(key: string) {
    const next = new Set(collapsedGroups);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsedGroups(next);
  }

  async function saveWorkspace() {
    const entries = makeWorkspaceEntries();
    if (!workspaceName.trim()) return;
    await ipc.workspaces.save({
      name: workspaceName.trim(),
      entries,
      activeEntryId: active === "connections" ? null : active,
    });
    setSaveOpen(false);
    setWorkspaceName("");
    await workspacesQuery.refetch();
  }

  function workspaceMatches(workspace: SavedWorkspace): Map<string, string> {
    const sessions = getOpenSessions().order.flatMap((id) => {
      const session = getSession(id);
      return session ? [session] : [];
    });
    return matchWorkspaceSessions(workspace.entries, sessions, isSessionLive);
  }

  function chooseWorkspace(workspace: SavedWorkspace) {
    if (openingWorkspace.current) return;
    if (workspaceMatches(workspace).size) setWorkspaceChoice(workspace);
    else void openWorkspace(workspace, false);
  }

  async function openWorkspace(workspace: SavedWorkspace, reuse: boolean) {
    if (openingWorkspace.current) return;
    openingWorkspace.current = true;
    const candidates = reuse ? getOpenSessions().order : [];
    const used = new Set<string>();
    try {
      const sessionMap = new Map<string, string>();
      for (const entry of workspace.entries) {
        let info = null;
        const beforeOpen = (session: SessionInfo) => {
          if (entry.panel) setSavedPanelLayout(session.sessionId, entry.panel);
          if (entry.terminalTabs) {
            const restored = freshTerminalTabs(entry.terminalTabs, entry.activeTerminalTabId);
            setSavedTerminalTabs(session.sessionId, restored.tabs, restored.activeId);
          }
        };
        if (entry.local) {
          info = await openLocalShell({ beforeOpen });
        } else if (entry.profileId) {
          const profile = await ipc.connections.get({ id: entry.profileId });
          const currentOrder = getOpenSessions().order;
          const existing =
            profile &&
            candidates
              .filter((id) => !used.has(id) && currentOrder.includes(id))
              .map(getSession)
              .find(
                (session) =>
                  session && isSessionLive(session.sessionId) && workspaceSessionMatchesProfile(session, profile),
              );
          if (existing) {
            used.add(existing.sessionId);
            info = existing;
          } else if (profile) info = await connectSavedProfile(profile, { beforeOpen });
          else toast.error(`Couldn't reopen ${entry.name}: its saved connection is missing.`);
        }
        if (info) {
          sessionMap.set(entry.id, info.sessionId);
        }
      }
      const activeEntry = workspace.activeEntryId ? sessionMap.get(workspace.activeEntryId) : null;
      if (activeEntry) setActiveView(activeEntry);
    } finally {
      openingWorkspace.current = false;
    }
  }

  async function deleteWorkspace(id: string) {
    await ipc.workspaces.delete({ id });
    await workspacesQuery.refetch();
  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-1.5 px-2 pb-2">
        <Input
          size="small"
          variant="filled"
          placeholder="Filter sessions…"
          aria-label="Filter sessions"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="flex-1 min-w-0"
        />
        <Button variant="transparent" size="small" iconOnly onClick={newConnection} aria-label="New connection">
          <PlusIcon className="size-3.5" />
        </Button>
      </div>

      <div className="px-1.5 pb-1">
        <button
          type="button"
          onClick={() => void openLocalShell()}
          className={cn(
            "flex w-full items-center gap-2 rounded-medium px-2 py-1.5 text-sm text-left text-primary hover:bg-control-subtle",
            focusRing,
          )}
        >
          <SquareTerminalIcon className="size-3.5 shrink-0 text-secondary" aria-hidden="true" />
          <span className="flex-1">Local shell</span>
          <kbd className="font-sans text-[11px] text-tertiary">
            {formatAccelerator(usePreferences().shortcuts.newLocalShell)}
          </kbd>
        </button>
      </div>

      <div className="border-y border-separator px-1.5 py-1.5">
        <div className="flex items-center gap-1 px-1 pb-1">
          <span className="flex-1 text-xs font-semibold text-secondary">Workspaces</span>
          <Button
            variant="transparent"
            size="small"
            iconOnly
            aria-label="Save workspace"
            title="Save workspace"
            onClick={() => setSaveOpen(true)}
          >
            <BookmarkIcon className="size-3.5" />
          </Button>
        </div>
        {(workspacesQuery.data?.workspaces ?? []).map((workspace) => (
          <div key={workspace.id} className="group flex items-center rounded-medium hover:bg-control-subtle">
            <button
              type="button"
              onClick={() => chooseWorkspace(workspace)}
              className={cn(
                "flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm text-primary",
                focusRing,
              )}
              title={`Open ${workspace.name}`}
            >
              <LayoutGridIcon className="size-3.5 shrink-0 text-secondary" />
              <span className="truncate">{workspace.name}</span>
              <span className="ml-auto text-[10px] text-tertiary">{workspace.entries.length}</span>
            </button>
            <Button
              variant="transparent"
              size="small"
              iconOnly
              aria-label={`Delete ${workspace.name}`}
              title={`Delete ${workspace.name}`}
              className="mr-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              onClick={() => setDeleteWorkspaceId(workspace.id)}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        ))}
        {workspacesQuery.isSuccess && (workspacesQuery.data?.workspaces.length ?? 0) === 0 && (
          <p className="px-2 py-1 text-[11px] text-tertiary">No saved workspaces.</p>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-1.5 pb-2">
        {connectionsQuery.isPending ? (
          <div role="status" aria-label="Loading connections" className="flex flex-col gap-1.5 px-2 py-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-6 animate-pulse rounded-medium bg-control-subtle" />
            ))}
          </div>
        ) : connectionsQuery.isError ? (
          <div role="alert" className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <p className="text-xs font-medium text-primary">Couldn&apos;t load connections</p>
            <p className="text-xs text-secondary select-text break-words">{errorMessage(connectionsQuery.error)}</p>
            <Button variant="filled" size="small" onClick={() => void connectionsQuery.refetch()}>
              <RotateCwIcon className="size-3.5" />
              Try Again
            </Button>
          </div>
        ) : groups.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-secondary">
            {profiles.length === 0 ? "No saved connections yet." : "No sessions match that filter."}
          </p>
        ) : (
          groups.map((group) => {
            const isCollapsed = collapsedGroups.has(group.key);
            return (
              <div key={group.key} className="mb-2">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroup(group.key)}
                  className={cn(
                    "flex w-full items-center gap-1 rounded-medium px-1.5 py-1 text-xs font-semibold text-secondary hover:text-primary",
                    focusRing,
                  )}
                >
                  <ChevronRightIcon className={cn("size-3 transition-transform", !isCollapsed && "rotate-90")} />
                  <span className="flex-1 truncate text-left">{group.name}</span>
                  <span className="font-normal text-tertiary">{group.profiles.length}</span>
                </button>
                {!isCollapsed &&
                  group.profiles.map((profile) => {
                    const openSessionId = openByProfile.get(profile.id);
                    const selected = openSessionId !== undefined && openSessionId === active;
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        onClick={() => (openSessionId ? setActiveView(openSessionId) : connectProfile(profile.id))}
                        title={`${profile.username}@${profile.host}:${profile.port}`}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-medium px-2 py-1.5 text-sm text-left transition-colors",
                          focusRing,
                          selected ? "bg-control text-primary" : "text-primary hover:bg-control-subtle",
                        )}
                      >
                        {openSessionId ? (
                          <SessionDot sessionId={openSessionId} className="size-2" />
                        ) : (
                          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-quaternary" />
                        )}
                        <span className="flex-1 min-w-0 truncate">{profile.name}</span>
                        {openSessionId && <span className="text-[11px] text-secondary">Open</span>}
                        <ProtocolBadge protocol={profile.protocol} size="small" hideIcon />
                      </button>
                    );
                  })}
              </div>
            );
          })
        )}
      </div>

      <div className="border-t border-separator p-2">
        <Button
          variant="transparent"
          size="small"
          className="w-full justify-start gap-2"
          onClick={() => setActiveView("connections")}
        >
          <LayoutGridIcon className="size-3.5" />
          Manage connections
        </Button>
      </div>
      <Dialog
        open={workspaceChoice !== null}
        onOpenChange={(open) => !open && setWorkspaceChoice(null)}
        title="Open saved workspace"
        description="Some connections already have live sessions. Reuse keeps their current layouts; opening fresh restores the saved layouts. Changed connections and local shells open fresh."
        size="small"
      >
        <div className="flex flex-col gap-2 p-4">
          <Button
            variant="accent"
            onClick={() => {
              const workspace = workspaceChoice;
              setWorkspaceChoice(null);
              if (workspace) void openWorkspace(workspace, true);
            }}
          >
            Reuse live sessions
          </Button>
          <Button
            variant="filled"
            onClick={() => {
              const workspace = workspaceChoice;
              setWorkspaceChoice(null);
              if (workspace) void openWorkspace(workspace, false);
            }}
          >
            Open fresh sessions
          </Button>
          <Button variant="transparent" onClick={() => setWorkspaceChoice(null)}>
            Cancel
          </Button>
        </div>
      </Dialog>
      <Dialog
        open={saveOpen}
        onOpenChange={setSaveOpen}
        title="Save workspace"
        description="Keeps open session order and layout. Credentials and authentication state are not saved."
        confirmLabel="Save"
        confirmDisabled={!workspaceName.trim()}
        onConfirm={() => void saveWorkspace()}
        form
      >
        <div className="p-4">
          <label className="flex flex-col gap-1.5 text-xs font-medium text-primary">
            Name
            <Input
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              placeholder="Development workspace"
              autoFocus
            />
          </label>
        </div>
      </Dialog>
      <AlertDialog
        open={deleteWorkspaceId !== null}
        onOpenChange={(open) => !open && setDeleteWorkspaceId(null)}
        title="Delete saved workspace?"
        description="The saved layout is removed. Open sessions and connection profiles are unchanged."
        confirmLabel="Delete"
        confirmVariant="destructive"
        onConfirm={() => {
          if (deleteWorkspaceId) void deleteWorkspace(deleteWorkspaceId);
          setDeleteWorkspaceId(null);
        }}
      />
    </div>
  );
}
