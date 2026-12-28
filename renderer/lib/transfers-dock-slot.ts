/**
 * The DOM element AppShell reserves along the bottom of the window, right of the icon rail and under the sidebar and
 * the session. The active file session's WorkspaceView portals its transfers panel into it; a popped-out window has
 * no slot, and shows the panel inside the session.
 */
import { createElementSlot } from "./element-slot";

const slot = createElementSlot();

export const setTransfersDockSlot = slot.set;
export const useTransfersDockSlot = slot.useElement;
