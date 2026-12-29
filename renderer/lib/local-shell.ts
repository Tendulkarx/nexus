/**
 * Opens a shell on this Mac as a new session tab. Shared by the tab strip,
 * Sessions sidebar, command palette and the File › New Local Shell menu item.
 */
import { ipc } from "./ipc";
import { setSession } from "./sessions";
import { addOpenSession } from "./open-sessions-store";
import { toast } from "./ui";
import { errorMessage } from "@shared/error-message";
import type { SessionInfo } from "@shared/ipc-contract";

export async function openLocalShell(
  options: { beforeOpen?: (info: SessionInfo) => void } = {},
): Promise<SessionInfo | null> {
  try {
    const info = await ipc.session.openLocal();
    try {
      options.beforeOpen?.(info);
    } catch (error) {
      await ipc.session.disconnect({ sessionId: info.sessionId }).catch(() => {});
      throw error;
    }
    setSession(info);
    addOpenSession(info.sessionId);
    return info;
  } catch (err) {
    toast.error(`Couldn't open a local shell: ${errorMessage(err)}`);
    return null;
  }
}
