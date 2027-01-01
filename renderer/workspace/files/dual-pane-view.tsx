import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";
import { ResizeHandle } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { resetPanelSize, setPanelSize, usePanelSize } from "@renderer/lib/panel-sizes";
import type { FsEntry, SessionInfo } from "@shared/ipc-contract";
import { ipc } from "@renderer/lib/ipc";
import { useRemoteCwd } from "@renderer/lib/remote-cwd-store";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { openDiffFor } from "@renderer/tools/tool-tabs";
import { FilePane, type FilePaneHandle } from "./file-pane";
import { compareRequest } from "./compare-selection";
import { lastLocalFolder, lastRemoteFolder, rememberLocalFolder, rememberRemoteFolder } from "./last-folders";
import { useTransferFlow, type TransferSource } from "./transfer-flow";

const SyncDialog = React.lazy(() => import("./sync-dialog").then((m) => ({ default: m.SyncDialog })));

interface DualPaneViewProps {
  session: SessionInfo;
  /** Which sides are on screen. The other one stays mounted, keeping its folder and selection. */
  showLocal: boolean;
  showRemote: boolean;
  /** Compare opens the Diff tool, which popped-out session windows don't have. */
  allowCompare: boolean;
}

/**
 * Local and remote file panes side by side. Every transfer goes through
 * useTransferFlow (conflict check, folder transfers, skipped report); the
 * folder a transfer lands in is refreshed when it finishes
 * (use-transfer-listing-refresh.ts). Each side reopens where it was left
 * (last-folders.ts). Memoised, and every handler passed to the panes is
 * stable, so neither pane re-renders for the other's navigation or for
 * transfer progress. Tab in a list moves to the other pane.
 */
export const DualPaneView = React.memo(function DualPaneView({
  session,
  showLocal,
  showRemote,
  allowCompare,
}: DualPaneViewProps) {
  const localRootsQuery = useQuery({
    queryKey: ["local:roots"],
    queryFn: () => ipc.local.roots(),
    staleTime: Infinity,
  });
  const localHome = localRootsQuery.data?.home ?? null;

  const [localPath, setLocalPath] = React.useState<string | null>(() => lastLocalFolder());
  const [remotePath, setRemotePath] = React.useState(() => lastRemoteFolder(session.profileId) ?? session.homeDir);
  const [syncTarget, setSyncTarget] = React.useState<{ localRoot: string; remoteRoot: string } | null>(null);
  const navigatedRemote = React.useRef(false);
  const localPane = React.useRef<FilePaneHandle>(null);
  const remotePane = React.useRef<FilePaneHandle>(null);
  const row = React.useRef<HTMLDivElement>(null);
  const localRatio = usePanelSize("localRatio");
  const both = showLocal && showRemote;
  const flow = useTransferFlow();

  // No remembered local folder: start at home once roots are loaded.
  React.useEffect(() => {
    if (localHome && !localPath) setLocalPath(localHome);
  }, [localHome, localPath]);

  // No remembered remote folder: the profile's most recent visit (remote-places recents, newest first), if any.
  React.useEffect(() => {
    const profileId = session.profileId;
    if (!profileId || lastRemoteFolder(profileId)) return;
    let cancelled = false;
    ipc.remotePlaces
      .listRecents({ profileId })
      .then(({ recents }) => {
        if (!cancelled && !navigatedRemote.current && recents[0]) setRemotePath(recents[0]);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.profileId]);

  React.useEffect(() => {
    if (localPath) rememberLocalFolder(localPath);
  }, [localPath]);
  React.useEffect(() => {
    rememberRemoteFolder(session.profileId, remotePath);
  }, [session.profileId, remotePath]);

  const navigateRemote = useStableCallback((path: string) => {
    navigatedRemote.current = true;
    setRemotePath(path);
  });

  // Terminal->file-pane cwd following, driven by OSC 7 (see remote-cwd-store.ts).
  const remoteCwd = useRemoteCwd(session.sessionId);
  React.useEffect(() => {
    if (remoteCwd) navigateRemote(remoteCwd.path);
  }, [remoteCwd, navigateRemote]);

  const upload = useStableCallback((items: TransferSource[]) => {
    void flow.start({ sessionId: session.sessionId, direction: "upload", destDir: remotePath, items });
  });

  const download = useStableCallback((items: TransferSource[]) => {
    if (!localPath) return;
    void flow.start({ sessionId: session.sessionId, direction: "download", destDir: localPath, items });
  });

  const handleSyncFromLocal = useStableCallback((entry: FsEntry) => {
    setSyncTarget({ localRoot: entry.path, remoteRoot: remotePath });
  });

  const handleSyncFromRemote = useStableCallback((entry: FsEntry) => {
    setSyncTarget({ localRoot: localPath ?? entry.path, remoteRoot: entry.path });
  });

  const buildCompareRequest = useStableCallback((active: FsEntry[], side: "local" | "remote") =>
    compareRequest(
      active,
      side,
      side === "local"
        ? showRemote
          ? (remotePane.current?.getSelectedFiles() ?? [])
          : []
        : showLocal
          ? (localPane.current?.getSelectedFiles() ?? [])
          : [],
      session.sessionId,
    ),
  );
  const canCompare = useStableCallback(
    (active: FsEntry[], side: "local" | "remote") => allowCompare && buildCompareRequest(active, side) !== null,
  );
  const compare = useStableCallback((active: FsEntry[], side: "local" | "remote") => {
    const files = buildCompareRequest(active, side);
    if (files) openDiffFor(files);
  });

  const focusRemote = useStableCallback(() => remotePane.current?.focus());
  const focusLocal = useStableCallback(() => localPane.current?.focus());

  if (!localPath) {
    return (
      <div className="panel h-full flex items-center justify-center" aria-busy="true">
        <Loader2Icon className="size-4 animate-spin text-tertiary" aria-label="Loading" />
      </div>
    );
  }

  return (
    <>
      <div ref={row} className="flex h-full min-w-0">
        <section
          aria-label="Files on this Mac"
          data-focus-outline=""
          className={cn("panel min-w-0 basis-0", !showLocal && "hidden")}
          style={{ flexGrow: both ? localRatio : 1 }}
        >
          <FilePane
            mode="local"
            path={localPath}
            homePath={localHome ?? "/"}
            onNavigate={setLocalPath}
            sessionId={session.sessionId}
            protocol={session.protocol}
            onTransfer={upload}
            transferFolder={showRemote ? undefined : remotePath}
            onReceive={download}
            onSyncFolder={handleSyncFromLocal}
            onCanCompare={canCompare}
            onCompare={compare}
            onSwitchPane={showRemote ? focusRemote : undefined}
            handleRef={localPane}
          />
        </section>
        {both && (
          <ResizeHandle
            between="column"
            label="Resize this Mac's files"
            sizes="before"
            value={localRatio * 100}
            onResize={(px) => setPanelSize("localRatio", px / (row.current?.clientWidth || 1))}
            onReset={() => resetPanelSize("localRatio")}
          />
        )}
        <section
          aria-label="Files on the server"
          data-focus-outline=""
          className={cn("panel min-w-0 basis-0", !showRemote && "hidden")}
          style={{ flexGrow: both ? 1 - localRatio : 1 }}
        >
          <FilePane
            mode="remote"
            path={remotePath}
            homePath={session.homeDir || "/"}
            onNavigate={navigateRemote}
            sessionId={session.sessionId}
            protocol={session.protocol}
            profileId={session.profileId}
            hostLabel={session.name || session.host}
            onTransfer={download}
            transferFolder={showLocal ? undefined : localPath}
            onReceive={upload}
            onSyncFolder={handleSyncFromRemote}
            onCanCompare={canCompare}
            onCompare={compare}
            onSwitchPane={showLocal ? focusLocal : undefined}
            handleRef={remotePane}
          />
        </section>
      </div>

      {flow.element}

      {syncTarget && (
        <React.Suspense fallback={null}>
          <SyncDialog
            open={!!syncTarget}
            onOpenChange={(open) => {
              if (!open) setSyncTarget(null);
            }}
            sessionId={session.sessionId}
            localRoot={syncTarget.localRoot}
            remoteRoot={syncTarget.remoteRoot}
          />
        </React.Suspense>
      )}
    </>
  );
});
