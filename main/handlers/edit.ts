/**
 * IPC handler for the "edit in default app" round-trip. Downloads the remote
 * file, opens it in the OS editor, and auto-uploads on save (see EditManager),
 * and for the in-app editor's open and conflict-checked save.
 */
import { ipcMain } from "electron";

import { asRecord, reqAnyString, reqNumber, reqString } from "./validate.js";
import { editManager } from "../services/edit-manager.js";
import { unsavedDocuments } from "../services/unsaved-documents.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";

export function registerEditHandlers(): void {
  ipcMain.handle(IPC.edit.open, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "edit:open");
    await editManager.open(
      reqString(obj, "sessionId", "edit:open"),
      reqString(obj, "path", "edit:open"),
    );
    return { ok: true as const };
  });

  ipcMain.handle(IPC.edit.quickSave, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "edit:quickSave");
    return editManager.quickSave(
      reqString(obj, "sessionId", "edit:quickSave"),
      reqString(obj, "path", "edit:quickSave"),
      reqAnyString(obj, "content", "edit:quickSave"),
      reqString(obj, "expectedVersion", "edit:quickSave"),
      obj.overwriteUnverified === true,
    );
  });

  ipcMain.handle(IPC.edit.quickOpen, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "edit:quickOpen");
    return editManager.quickOpen(
      reqString(obj, "sessionId", "edit:quickOpen"),
      reqString(obj, "path", "edit:quickOpen"),
    );
  });

  ipcMain.handle(IPC.edit.unsavedCount, async (event, payload: unknown) => {
    unsavedDocuments.set(event.sender, reqNumber(asRecord(payload, "edit:unsavedCount"), "count", "edit:unsavedCount"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.edit.held, async (event, payload: unknown) => {
    const obj = asRecord(payload, "edit:held");
    unsavedDocuments.acknowledge(event.sender, reqNumber(obj, "id", "edit:held"), reqNumber(obj, "count", "edit:held"));
    return { ok: true as const };
  });
}
