/**
 * IPC handlers for per-session SSH port forwards (local, remote and dynamic/SOCKS;
 * see PortForwardManager) and for the saved, per-profile tunnels in
 * saved-forwards-store.ts.
 */
import { ipcMain } from "electron";

import { asRecord, optString, reqNumber, reqString } from "./validate.js";
import { logger } from "../logger.js";
import { connectionStore } from "../services/connection-store.js";
import { portForwardManager } from "../services/port-forward-manager.js";
import { coerceSavedForwardRule, savedForwardsStore } from "../services/saved-forwards-store.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { PortForwardStartRequest, PortForwardType } from "@shared/ipc-contract";

const FORWARD_TYPES: PortForwardType[] = ["local", "remote", "dynamic"];

export function registerPortForwardHandlers(): void {
  ipcMain.handle(IPC.portForward.start, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "portForward:start");
    const type = reqString(obj, "type", "portForward:start") as PortForwardType;
    if (!FORWARD_TYPES.includes(type)) {
      throw new Error(`portForward:start: invalid type "${type}"`);
    }
    const request: PortForwardStartRequest = {
      sessionId: reqString(obj, "sessionId", "portForward:start"),
      type,
      srcHost: optString(obj, "srcHost"),
      srcPort: reqNumber(obj, "srcPort", "portForward:start"),
      dstHost: optString(obj, "dstHost"),
      dstPort: typeof obj.dstPort === "number" ? obj.dstPort : undefined,
    };
    return portForwardManager.start(request);
  });

  ipcMain.handle(IPC.portForward.stop, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "portForward:stop");
    await portForwardManager.stop(reqString(obj, "id", "portForward:stop"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.portForward.list, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "portForward:list");
    return portForwardManager.list(reqString(obj, "sessionId", "portForward:list"));
  });

  ipcMain.handle(IPC.portForwardRules.listSaved, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "portForward:listSaved");
    return savedForwardsStore.list(reqString(obj, "profileId", "portForward:listSaved"));
  });

  ipcMain.handle(IPC.portForwardRules.saveRule, async (_e, payload: unknown) => {
    const rule = coerceSavedForwardRule(payload, "portForward:saveRule");
    if (!(await connectionStore.getRaw(rule.profileId))) throw new Error("That connection no longer exists");
    return savedForwardsStore.save(rule);
  });

  ipcMain.handle(IPC.portForwardRules.deleteRule, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "portForward:deleteRule");
    await savedForwardsStore.delete(reqString(obj, "id", "portForward:deleteRule"));
    return { ok: true as const };
  });

  // A profile's saved tunnels go with it, whether it was deleted here or by connection sync.
  connectionStore.onProfilesDeleted((ids) => {
    for (const id of ids) {
      savedForwardsStore
        .deleteForProfile(id)
        .catch((err) => logger.warn("port-forwards", "Couldn't delete a deleted connection's saved tunnels", err));
    }
  });
}
