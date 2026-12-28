/**
 * The DOM element AppShell reserves for the Files sidebar view. Each file
 * session's WorkspaceView portals its compact remote browser into it (see
 * workspace/files/remote-files-panel.tsx), so the browser keeps the
 * workspace's own transfer queue and state while appearing in the shell's
 * sidebar.
 */
import { createElementSlot } from "./element-slot";

const slot = createElementSlot();

export const setFilesSidebarSlot = slot.set;
export const useFilesSidebarSlot = slot.useElement;
