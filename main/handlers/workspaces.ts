import { ipcMain } from "electron";
import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { SavedWorkspaceSaveRequest } from "../../renderer/shared/ipc-contract.js";
import { savedWorkspaceStore } from "../services/saved-workspace-store.js";
import { asRecord, optString, reqString } from "./validate.js";

export function registerWorkspaceHandlers(): void {
  ipcMain.handle(IPC.workspaces.list, async () => ({
    workspaces: await savedWorkspaceStore.list(),
  }));

  ipcMain.handle(IPC.workspaces.save, async (_event, payload: unknown) => {
    const obj = asRecord(payload, "workspaces:save");
    const entriesValue = obj.entries;
    if (!Array.isArray(entriesValue)) throw new Error("workspaces:save.entries must be an array");
    const request: SavedWorkspaceSaveRequest = {
      id: optString(obj, "id"),
      name: reqString(obj, "name", "workspaces:save"),
      entries: entriesValue as SavedWorkspaceSaveRequest["entries"],
      activeEntryId: optString(obj, "activeEntryId") ?? null,
    };
    return savedWorkspaceStore.save(request);
  });

  ipcMain.handle(IPC.workspaces.delete, async (_event, payload: unknown) => {
    const obj = asRecord(payload, "workspaces:delete");
    const id = reqString(obj, "id", "workspaces:delete");
    return { ok: await savedWorkspaceStore.delete(id) };
  });
}
