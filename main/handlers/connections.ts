/**
 * IPC handlers for connection-profile and folder CRUD. Thin — all logic lives in
 * ConnectionStore. Renderer never receives stored secrets (DTOs only).
 */
import { ipcMain } from "electron";

import { asRecord, optString, reqBool, reqNumber, reqString } from "./validate.js";
import { coerceConnectionInput, coerceConnectionPatch } from "../services/connection-input.js";
import { connectionStore } from "../services/connection-store.js";
import { connectionSyncService } from "../services/connection-sync-service.js";
import { checkReachable } from "../services/reachability.js";
import { exportConnections, importConnections } from "../services/connection-transfer.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";

export function registerConnectionHandlers(): void {
  ipcMain.handle(IPC.connections.list, async () => connectionStore.list());

  ipcMain.handle(IPC.connections.get, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:get");
    return connectionStore.get(reqString(obj, "id", "connections:get"));
  });

  ipcMain.handle(IPC.connections.create, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:create");
    const result = await connectionStore.create(coerceConnectionInput(obj.input, "connections:create.input"));
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.connections.update, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:update");
    const id = reqString(obj, "id", "connections:update");
    const result = await connectionStore.update(id, coerceConnectionPatch(obj.patch, "connections:update.patch"));
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.connections.delete, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:delete");
    await connectionStore.delete(reqString(obj, "id", "connections:delete"));
    connectionSyncService.notifyLocalChange();
    return { ok: true as const };
  });

  ipcMain.handle(IPC.connections.moveToFolder, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:moveToFolder");
    const id = reqString(obj, "id", "connections:moveToFolder");
    const folderId = optString(obj, "folderId") ?? null;
    const result = await connectionStore.moveToFolder(id, folderId);
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.connections.checkReachability, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:checkReachability");
    const host = reqString(obj, "host", "connections:checkReachability");
    const port = reqNumber(obj, "port", "connections:checkReachability");
    const reachable = await checkReachable(host, port);
    return { reachable };
  });

  ipcMain.handle(IPC.connections.export, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:export");
    const filePath = reqString(obj, "filePath", "connections:export");
    const includeSecrets = reqBool(obj, "includeSecrets", "connections:export");
    const profileIds = Array.isArray(obj.profileIds)
      ? obj.profileIds.filter((id): id is string => typeof id === "string")
      : undefined;
    return exportConnections({ filePath, includeSecrets, profileIds, password: optString(obj, "password") });
  });

  ipcMain.handle(IPC.connections.import, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "connections:import");
    const filePath = reqString(obj, "filePath", "connections:import");
    const result = await importConnections({ filePath, password: optString(obj, "password") });
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.folders.create, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "folders:create");
    const result = await connectionStore.createFolder(
      reqString(obj, "name", "folders:create"),
      optString(obj, "parentId") ?? null,
    );
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.folders.rename, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "folders:rename");
    const result = await connectionStore.renameFolder(
      reqString(obj, "id", "folders:rename"),
      reqString(obj, "name", "folders:rename"),
    );
    connectionSyncService.notifyLocalChange();
    return result;
  });

  ipcMain.handle(IPC.folders.delete, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "folders:delete");
    await connectionStore.deleteFolder(reqString(obj, "id", "folders:delete"));
    connectionSyncService.notifyLocalChange();
    return { ok: true as const };
  });
}
