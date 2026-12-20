/**
 * The Connections tab: Quick Connect, the toolbar, the connection list, and
 * every dialog the list opens. AppShell keeps it mounted in the main window,
 * so it also hosts the shared connect flow's password prompt and main's
 * interactive sign-in prompts (AuthPromptHost), and answers
 * NEW_CONNECTION_EVENT, NEW_FOLDER_EVENT and CONNECT_PROFILE_EVENT.
 */
import * as React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertDialog, ScrollArea, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import {
  NEW_CONNECTION_EVENT,
  NEW_FOLDER_EVENT,
  CONNECT_PROFILE_EVENT,
  type ConnectProfileEventDetail,
} from "@renderer/lib/menu-events";
import { usePersistedState } from "@renderer/lib/hooks";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { groupProfiles } from "@renderer/main/shell/group-profiles";
import { QuickConnectBar } from "./quick-connect-bar";
import { SshConfigImportDialog } from "./ssh-config-import-dialog";
import { SessionImportDialog } from "./session-import-dialog";
import { collectTags } from "./tag-filter";
import {
  SHOW_ALL,
  emptyListKind,
  filterProfiles,
  matchesShowItem,
  resolveShowItem,
  showItems,
  type ShowItem,
} from "./connection-filters";
import { ConnectionsToolbar, type ViewMode } from "./connections-toolbar";
import { ConnectionList, type ConnectionSection } from "./connection-list";
import { ConnectionEditorDialog, type EditorTarget } from "./connection-editor-dialog";
import { ExportConnectionsDialog, ImportConnectionsDialog, NewFolderDialog } from "./connection-transfer-dialogs";
import { useConnect } from "./use-connect";
import { onEditProfileRequest } from "./connect-store";
import { PasswordPromptHost } from "./password-prompt";
import { AuthPromptHost } from "./auth-prompt-host";

export function ConnectionManagerView() {
  const qc = useQueryClient();
  const { connect, isConnecting } = useConnect();

  const [show, setShow] = React.useState<ShowItem>(SHOW_ALL);
  const [search, setSearch] = React.useState("");
  const [selectedTags, setSelectedTags] = React.useState<string[]>([]);
  const [editor, setEditor] = React.useState<EditorTarget | null>(null);
  const [showNewFolder, setShowNewFolder] = React.useState(false);
  const [showSshConfigImport, setShowSshConfigImport] = React.useState(false);
  const [sessionImportFile, setSessionImportFile] = React.useState<string | null>(null);
  const [showExport, setShowExport] = React.useState(false);
  const [importFilePath, setImportFilePath] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<ConnectionProfileDTO | null>(null);
  const [viewMode, setViewMode] = usePersistedState<ViewMode>("connection-manager:view-mode", "grid");

  const connectionsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => ipc.connections.list(),
  });

  // Cross-device sync applies remote changes directly through connectionStore
  // (connection-sync-service.ts), bypassing the create/update/delete calls
  // here, so a pulled-in profile or folder needs its own invalidation.
  React.useEffect(() => {
    return ipc.connectionSync.onStatusChanged(() => {
      void qc.invalidateQueries({ queryKey: ["connections"] });
    });
  }, [qc]);

  const deleteConnectionMutation = useMutation({
    mutationFn: (id: string) => ipc.connections.delete({ id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["connections"] }),
    onError: (err) => toast.error("Couldn't delete the connection", { description: errorMessage(err) }),
  });

  React.useEffect(() => {
    const handler = () => setEditor({ mode: "new" });
    window.addEventListener(NEW_CONNECTION_EVENT, handler);
    return () => window.removeEventListener(NEW_CONNECTION_EVENT, handler);
  }, []);

  React.useEffect(() => {
    const handler = () => setShowNewFolder(true);
    window.addEventListener(NEW_FOLDER_EVENT, handler);
    return () => window.removeEventListener(NEW_FOLDER_EVENT, handler);
  }, []);

  // Connect requests from the shell's Sessions sidebar, and "Edit" from a
  // failed-connect toast. Re-subscribed when the list changes so the lookup
  // never reads a stale snapshot.
  const profilesForLookup = connectionsQuery.data?.profiles;
  React.useEffect(() => {
    const handler = (e: Event) => {
      const { profileId } = (e as CustomEvent<ConnectProfileEventDetail>).detail;
      const profile = profilesForLookup?.find((p) => p.id === profileId);
      if (profile) void connect(profile);
    };
    window.addEventListener(CONNECT_PROFILE_EVENT, handler);
    const stopEdit = onEditProfileRequest((profileId) => {
      const profile = profilesForLookup?.find((p) => p.id === profileId);
      if (profile) setEditor({ mode: "edit", profile });
    });
    return () => {
      window.removeEventListener(CONNECT_PROFILE_EVENT, handler);
      stopEdit();
    };
  }, [profilesForLookup, connect]);

  const { profiles = [], folders = [] } = connectionsQuery.data ?? {};

  const items = showItems(profiles, folders);
  const activeShow = resolveShowItem(show, items);
  const showOptions = items.map((item) => ({
    item,
    count: profiles.filter((p) => matchesShowItem(p, item)).length,
  }));
  const filters = { search, show: activeShow, tags: selectedTags };
  const filteredProfiles = filterProfiles(profiles, filters);
  const allTags = collectTags(profiles);

  // Folder headings, as in the Sessions sidebar. Not for Recent (its order is the point) or a single
  // folder (the Show menu already names it), and no heading when there are no folders at all.
  const sections: ConnectionSection[] =
    activeShow.kind === "recent" || activeShow.kind === "folder" || folders.length === 0
      ? [{ key: "all", name: null, profiles: filteredProfiles }]
      : groupProfiles(filteredProfiles, folders, "");

  async function pickSessionImportFile() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Import Sessions",
      message: "Choose a session .ini file or a .mxtsessions export",
      properties: ["openFile"],
      filters: [{ name: "Saved sessions", extensions: ["ini", "mxtsessions"] }],
    });
    const filePath = result.filePaths[0];
    if (!result.canceled && filePath) setSessionImportFile(filePath);
  }

  async function pickConnectionsImportFile() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Import Connections",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    const filePath = result.filePaths[0];
    if (!result.canceled && filePath) setImportFilePath(filePath);
  }

  async function handleMoreActions() {
    const CMD_NEW_FOLDER = 1;
    const CMD_SSH_IMPORT = 2;
    const CMD_EXPORT = 3;
    const CMD_IMPORT = 4;
    const CMD_SESSION_IMPORT = 5;
    const result = await window.nexusAPI.Menu.popup({
      items: [
        { label: "New Folder…", commandId: CMD_NEW_FOLDER },
        { type: "separator" },
        { label: "Import from SSH Config…", commandId: CMD_SSH_IMPORT },
        { label: "Import Sessions from File…", commandId: CMD_SESSION_IMPORT },
        { type: "separator" },
        { label: "Export Connections…", commandId: CMD_EXPORT },
        { label: "Import Connections…", commandId: CMD_IMPORT },
      ],
    });
    if (result.commandId === null) return;
    if (result.commandId === CMD_NEW_FOLDER) setShowNewFolder(true);
    else if (result.commandId === CMD_SSH_IMPORT) setShowSshConfigImport(true);
    else if (result.commandId === CMD_EXPORT) setShowExport(true);
    else if (result.commandId === CMD_IMPORT) void pickConnectionsImportFile();
    else if (result.commandId === CMD_SESSION_IMPORT) void pickSessionImportFile();
  }

  function clearFilters() {
    setSearch("");
    setShow(SHOW_ALL);
    setSelectedTags([]);
  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 min-h-0 flex flex-col">
        <QuickConnectBar />

        <ScrollArea
          className="flex-1"
          toolbar={
            <ConnectionsToolbar
              search={search}
              onSearchChange={setSearch}
              show={activeShow}
              showOptions={showOptions}
              onShowChange={setShow}
              matchCount={filteredProfiles.length}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              allTags={allTags}
              selectedTags={selectedTags}
              onToggleTag={(tag) =>
                setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]))
              }
              onClearTags={() => setSelectedTags([])}
              onNewConnection={() => setEditor({ mode: "new" })}
              onMoreActions={() => void handleMoreActions()}
            />
          }
        >
          <ConnectionList
            status={connectionsQuery.status}
            error={connectionsQuery.error}
            onRetry={() => void connectionsQuery.refetch()}
            sections={sections}
            emptyKind={filteredProfiles.length === 0 ? emptyListKind(profiles.length, filters) : null}
            viewMode={viewMode}
            isConnecting={isConnecting}
            onConnect={(profile) => void connect(profile)}
            onEdit={(profile) => setEditor({ mode: "edit", profile })}
            onDuplicate={(profile) => setEditor({ mode: "duplicate", profile })}
            onDelete={setDeleteTarget}
            onNewConnection={() => setEditor({ mode: "new" })}
            onClearSearch={() => setSearch("")}
            onClearFilters={clearFilters}
          />
        </ScrollArea>
      </div>

      <ConnectionEditorDialog
        target={editor}
        folders={folders}
        onClose={() => setEditor(null)}
        onSaved={(profile, mode, connectNow) => {
          setEditor(null);
          void qc.invalidateQueries({ queryKey: ["connections"] });
          if (connectNow) void connect(profile);
          else toast.success(mode === "edit" ? `Updated ${profile.name}` : `Saved ${profile.name}`);
        }}
      />

      <ExportConnectionsDialog open={showExport} onOpenChange={setShowExport} profiles={profiles} />
      <ImportConnectionsDialog filePath={importFilePath} onClose={() => setImportFilePath(null)} />
      <NewFolderDialog open={showNewFolder} onOpenChange={setShowNewFolder} />
      <SshConfigImportDialog open={showSshConfigImport} onOpenChange={setShowSshConfigImport} />
      <SessionImportDialog path={sessionImportFile} onClose={() => setSessionImportFile(null)} />

      {deleteTarget && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          title={`Delete “${deleteTarget.name}”?`}
          description="This connection and its saved password will be permanently deleted."
          confirmLabel="Delete"
          confirmVariant="destructive"
          onConfirm={() => {
            deleteConnectionMutation.mutate(deleteTarget.id);
            setDeleteTarget(null);
          }}
        />
      )}

      <PasswordPromptHost />
      <AuthPromptHost />
    </div>
  );
}
