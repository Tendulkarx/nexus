/**
 * Compact remote file browser for the shell's Files sidebar. Rendered by
 * WorkspaceView through a portal (lib/files-sidebar-slot.ts) so uploads and
 * downloads land in that session's transfer queue. Follows the terminal's
 * working directory like the dual-pane view's remote side, and opens on the
 * connection's last remote folder (last-folders.ts). With no local pane
 * beside it, downloads go to Settings › Files' folder (~/Downloads by default)
 * and uploads come from Finder drops or Upload… in the empty-space menu.
 */
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ipc } from "@renderer/lib/ipc";
import { useRemoteCwd } from "@renderer/lib/remote-cwd-store";
import { getPreferences } from "@renderer/lib/preferences";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { expandHome } from "@shared/preferences";
import type { SessionInfo } from "@shared/ipc-contract";
import { FilePane } from "./file-pane";
import { lastRemoteFolder, rememberRemoteFolder } from "./last-folders";
import { joinPath } from "./transfer-plan";
import { useTransferFlow, type TransferSource } from "./transfer-flow";

interface RemoteFilesPanelProps {
  session: SessionInfo;
}

export const RemoteFilesPanel = React.memo(function RemoteFilesPanel({ session }: RemoteFilesPanelProps) {
  const [remotePath, setRemotePath] = React.useState(() => lastRemoteFolder(session.profileId) ?? session.homeDir);
  const rootsQuery = useQuery({ queryKey: ["local:roots"], queryFn: () => ipc.local.roots(), staleTime: Infinity });
  const flow = useTransferFlow();

  const remoteCwd = useRemoteCwd(session.sessionId);
  React.useEffect(() => {
    if (remoteCwd) setRemotePath(remoteCwd.path);
  }, [remoteCwd]);

  React.useEffect(() => {
    rememberRemoteFolder(session.profileId, remotePath);
  }, [session.profileId, remotePath]);

  // Stable, so the memoised pane isn't re-rendered by them; the listing refreshes when the transfer finishes.
  const upload = useStableCallback((items: TransferSource[]) => {
    void flow.start({ sessionId: session.sessionId, direction: "upload", destDir: remotePath, items });
  });

  const download = useStableCallback((items: TransferSource[]) => {
    const home = rootsQuery.data?.home;
    if (!home) return;
    const chosen = getPreferences().files.downloadDir;
    const destDir = chosen ? expandHome(chosen, home) : joinPath(home, "Downloads");
    void flow.start({ sessionId: session.sessionId, direction: "download", destDir, items });
  });

  return (
    <>
      <FilePane
        mode="remote"
        path={remotePath}
        homePath={session.homeDir || "/"}
        onNavigate={setRemotePath}
        sessionId={session.sessionId}
        protocol={session.protocol}
        profileId={session.profileId}
        hostLabel={session.name || session.host}
        onTransfer={download}
        onReceive={upload}
      />
      {flow.element}
    </>
  );
});
