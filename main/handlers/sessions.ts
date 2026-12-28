/**
 * IPC handlers for connection sessions (connect / disconnect / list).
 */
import { ipcMain } from "electron";

import { asRecord, optString, reqString } from "./validate.js";
import { logger } from "../logger.js";
import { coerceConnectionInput } from "../services/connection-input.js";
import { editManager } from "../services/edit-manager.js";
import { portForwardManager } from "../services/port-forward-manager.js";
import { autoStartSavedForwards } from "../services/saved-forwards-store.js";
import { sessionManager } from "../services/session-manager.js";
import { sessionOwnership } from "../services/session-ownership.js";
import { signInFactoryFor } from "../services/sign-in.js";
import { transferManager } from "../services/transfer-manager.js";
import { listSerialPorts } from "../services/sessions/serial-session.js";
import { findLocalDisplay, isXQuartzInstalled } from "../services/x11.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { SessionConnectRequest } from "@shared/ipc-contract";

export function registerSessionHandlers(): void {
  // Whatever ends a session (disconnect, dropped connection, last window
  // gone) also stops its port forwards and edit watchers and forgets which
  // windows used it. Terminals end with the session's own close().
  sessionManager.addTeardownHook(async (sessionId) => {
    editManager.closeForSession(sessionId);
    // Kept as paused, to retry once reconnected. Queued ones would otherwise each fail against a dead session.
    transferManager.pauseForSession(sessionId);
    await portForwardManager.closeForSession(sessionId);
    sessionOwnership.forget(sessionId);
  });
  sessionOwnership.setOrphanHandler((sessionIds, reason) => {
    for (const sessionId of sessionIds) {
      logger.info("sessions", "Closing session after its window went away", { sessionId, reason });
      sessionManager
        .disconnect(sessionId)
        .catch((err) => logger.warn("sessions", "Failed to close orphaned session", err));
    }
  });

  ipcMain.handle(IPC.session.connect, async (event, payload: unknown) => {
    const obj = asRecord(payload, "session:connect");
    const request: SessionConnectRequest = {
      profileId: optString(obj, "profileId"),
      // Same checks as saving a profile; a quick connect may leave the name blank.
      inlineProfile: obj.inlineProfile
        ? coerceConnectionInput(obj.inlineProfile, "session:connect.inlineProfile", { requireName: false })
        : undefined,
      secret: optString(obj, "secret") ?? null,
    };
    // Sign-in prompts (MFA codes, a password that isn't saved) go to the window that asked to connect.
    const info = await sessionManager.connect(request, {
      owner: event.sender,
      signInFor: signInFactoryFor(request.profileId),
    });
    sessionOwnership.claim(info.sessionId, event.sender);
    // Saved tunnels start in the background; one that fails shows up as an "error" forward, never a failed connect.
    if (sessionManager.has(info.sessionId)) {
      void autoStartSavedForwards(info, portForwardManager).catch((err) =>
        logger.warn("sessions", "Saved tunnels didn't start", err),
      );
    }
    return info;
  });

  ipcMain.handle(IPC.session.openLocal, async (event) => {
    const info = sessionManager.openLocal();
    sessionOwnership.claim(info.sessionId, event.sender);
    return info;
  });

  ipcMain.handle(IPC.session.x11Status, async () => ({
    xquartzInstalled: await isXQuartzInstalled(),
    display: await findLocalDisplay(),
  }));

  ipcMain.handle(IPC.session.serialPorts, async () => listSerialPorts());

  ipcMain.handle(IPC.session.disconnect, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "session:disconnect");
    const sessionId = reqString(obj, "sessionId", "session:disconnect");
    // Port forwards and edit watchers are closed by the teardown hook above.
    await sessionManager.disconnect(sessionId);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.session.list, async () => sessionManager.list());
}
