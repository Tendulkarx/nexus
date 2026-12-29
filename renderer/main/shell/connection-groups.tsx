import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRightIcon,
  ClockIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PlusIcon,
  StarIcon,
  UsersIcon,
} from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import { setActiveView } from "@renderer/lib/open-sessions-store";
import { AlertDialog, Button, Dialog, Input, ProtocolBadge, focusRing, toast } from "@renderer/lib/ui";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO, Folder } from "@shared/ipc-contract";
import { NewFolderDialog } from "@renderer/connection-manager/connection-transfer-dialogs";
import {
  selectConnection,
  selectConnectionGroup,
  useConnectionBrowser,
} from "@renderer/connection-manager/connection-browser-store";
import {
  matchesSearch,
  matchesShowItem,
  showItemKey,
  type ShowItem,
} from "@renderer/connection-manager/connection-filters";
import { folderLabel } from "@renderer/connection-manager/folder-label";
import { SessionDot } from "./session-dot";
import { sidebarGroupProfiles } from "./group-profiles";

export function ConnectionGroups({
  profiles,
  folders,
  filter,
  openByProfile,
  active,
  onConnect,
}: {
  profiles: ConnectionProfileDTO[];
  folders: Folder[];
  filter: string;
  openByProfile: ReadonlyMap<string, string>;
  active: string;
  onConnect: (profileId: string) => void;
}) {
  const qc = useQueryClient();
  const { show, favorites, selectedId } = useConnectionBrowser();
  const [creating, setCreating] = React.useState(false);
  const [renaming, setRenaming] = React.useState<Folder | null>(null);
  const [name, setName] = React.useState("");
  const [deleting, setDeleting] = React.useState<Folder | null>(null);
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(new Set());
  const folderIds = new Set(folders.map((folder) => folder.id));
  const matchingProfiles = profiles.filter((profile) => matchesSearch(profile, filter));
  const invalidate = () => void qc.invalidateQueries({ queryKey: ["connections"] });
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => ipc.folders.rename({ id, name }),
    onSuccess: () => {
      setRenaming(null);
      invalidate();
    },
    onError: (error) => toast.error("Couldn't rename the group", { description: errorMessage(error) }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => ipc.folders.delete({ id }),
    onSuccess: (_, id) => {
      if (show.kind === "folder" && show.folder.id === id) selectConnectionGroup({ kind: "all" });
      invalidate();
    },
    onError: (error) => toast.error("Couldn't delete the group", { description: errorMessage(error) }),
  });

  function navigate(item: ShowItem) {
    selectConnectionGroup(item);
    setActiveView("connections");
  }

  async function groupMenu(folder: Folder) {
    const result = await window.nexusAPI.Menu.popup({
      items: [
        { label: "Rename Group…", commandId: 1 },
        { type: "separator" },
        { label: "Delete Group…", commandId: 2 },
      ],
    });
    if (result.commandId === 1) {
      setName(folder.name);
      setRenaming(folder);
    } else if (result.commandId === 2) setDeleting(folder);
  }

  function groupButton(item: ShowItem, label: string, icon: React.ReactNode, folder?: Folder) {
    const count = profiles.filter((profile) => matchesShowItem(profile, item, favorites, folderIds)).length;
    const hasChildren = item.kind === "folder" || item.kind === "ungrouped";
    const key = showItemKey(item);
    const expanded = !collapsedGroups.has(key);
    const children = hasChildren
      ? sidebarGroupProfiles(profiles, item.kind === "folder" ? item.folder.id : null, folderIds, filter)
      : [];
    const selected = active === "connections" && showItemKey(show) === key;
    return (
      <div key={key}>
        <div
          className="flex items-center"
          onContextMenu={
            folder
              ? (event) => {
                  event.preventDefault();
                  void groupMenu(folder);
                }
              : undefined
          }
        >
          {hasChildren && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              aria-label={`${expanded ? "Collapse" : "Expand"} group ${label}`}
              aria-expanded={expanded}
              className="text-tertiary hover:text-primary"
              onClick={() =>
                setCollapsedGroups((previous) => {
                  const next = new Set(previous);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })
              }
            >
              <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
            </Button>
          )}
          <button
            type="button"
            onClick={() => navigate(item)}
            aria-current={selected ? "page" : undefined}
            data-selected={selected}
            title={label}
            className={cn(
              "selectable-row relative flex min-w-0 flex-1 items-center gap-2 rounded-medium px-2 py-1.5 text-left text-sm",
              focusRing,
              selected ? "text-primary" : "text-secondary hover:text-primary",
            )}
          >
            <span className={cn("flex shrink-0", selected ? "text-accent" : "text-tertiary")}>{icon}</span>
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <span className="rounded-pill bg-control-subtle px-1.5 text-[10px] text-tertiary">{count}</span>
          </button>
          {folder && (
            <Button
              variant="transparent"
              size="small"
              iconOnly
              aria-label={`Actions for group ${label}`}
              onClick={() => void groupMenu(folder)}
            >
              <MoreHorizontalIcon className="size-3.5" />
            </Button>
          )}
        </div>
        {hasChildren && expanded && (
          <div className="ml-4 border-l border-separator pl-2">
            {children.map((profile) => {
              const openSessionId = openByProfile.get(profile.id);
              const activate = () => (openSessionId ? setActiveView(openSessionId) : onConnect(profile.id));
              return (
                <button
                  key={profile.id}
                  type="button"
                  onClick={() => selectConnection(profile.id)}
                  onDoubleClick={activate}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      activate();
                    }
                  }}
                  aria-pressed={selectedId === profile.id}
                  data-selected={selectedId === profile.id}
                  title={`${profile.username}@${profile.host}:${profile.port}`}
                  className={cn(
                    "selectable-row relative flex w-full items-center gap-2 rounded-medium px-2 py-1.5 text-left text-sm text-primary",
                    focusRing,
                  )}
                >
                  {openSessionId ? (
                    <SessionDot sessionId={openSessionId} className="size-2" />
                  ) : (
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-quaternary" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                  {openSessionId && <span className="text-[11px] text-secondary">Open</span>}
                  <ProtocolBadge protocol={profile.protocol} size="small" hideIcon />
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pb-2">
      {groupButton({ kind: "all" }, "All Connections", <UsersIcon className="size-3.5 shrink-0" />)}
      {groupButton({ kind: "favorites" }, "Favorites", <StarIcon className="size-3.5 shrink-0" />)}
      {groupButton({ kind: "recent" }, "Recent", <ClockIcon className="size-3.5 shrink-0" />)}
      <div className="flex items-center px-2 pt-2">
        <span className="flex-1 text-[10px] font-semibold uppercase tracking-wide text-tertiary">Groups</span>
        <Button
          variant="transparent"
          size="small"
          iconOnly
          aria-label="New group"
          title="New group"
          onClick={() => setCreating(true)}
        >
          <PlusIcon className="size-3.5" />
        </Button>
      </div>
      {[...folders]
        .sort((a, b) => folderLabel(a, folders).localeCompare(folderLabel(b, folders)))
        .map((folder) =>
          groupButton(
            { kind: "folder", folder },
            folderLabel(folder, folders),
            <FolderIcon className="size-3.5 shrink-0" />,
            folder,
          ),
        )}
      {groupButton({ kind: "ungrouped" }, "Ungrouped", <FolderIcon className="size-3.5 shrink-0" />)}
      {filter.trim() && matchingProfiles.length === 0 && (
        <p className="px-2 py-3 text-center text-xs text-secondary">No sessions match that filter.</p>
      )}
      <NewFolderDialog open={creating} onOpenChange={setCreating} />
      <Dialog
        open={renaming !== null}
        onOpenChange={(open) => !open && setRenaming(null)}
        title="Rename group"
        size="small"
        form
        confirmLabel="Rename"
        confirmDisabled={!name.trim() || rename.isPending}
        onConfirm={() => renaming && rename.mutate({ id: renaming.id, name: name.trim() })}
      >
        <label className="flex flex-col gap-1.5 p-4 text-xs font-medium text-primary">
          Name
          <Input autoFocus value={name} onChange={(event) => setName(event.target.value)} />
        </label>
      </Dialog>
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete group “${deleting?.name ?? ""}”?`}
        description="Connections in this group move to Ungrouped; nested groups are kept. Group deletion does not sync to other devices and a later sync may restore it."
        confirmLabel="Delete group"
        confirmVariant="destructive"
        onConfirm={() => {
          if (deleting) remove.mutate(deleting.id);
          setDeleting(null);
        }}
      />
    </div>
  );
}
