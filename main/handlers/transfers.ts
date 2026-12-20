/**
 * IPC handlers for file transfers. Start returns a transferId immediately;
 * the transfer may wait in its session's queue, and active/progress/done/error
 * stream back as events (see TransferManager).
 */
import { ipcMain } from "electron";

import { asRecord, reqString } from "./validate.js";
import { folderTransferService } from "../services/folder-transfer.js";
import { sessionManager } from "../services/session-manager.js";
import { checkTransferConflicts } from "../services/transfer-conflicts.js";
import { transferManager } from "../services/transfer-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  TransferCheckConflictsRequest,
  TransferConflictCheckItem,
  TransferFolderRequest,
} from "@shared/ipc-contract";

/** Upper bound on items per conflict check, so one IPC call can't fan out unboundedly. */
export const MAX_CONFLICT_ITEMS = 10_000;

export function parseCheckConflictsRequest(payload: unknown): TransferCheckConflictsRequest {
  const context = "transfer:checkConflicts";
  const obj = asRecord(payload, context);
  const direction = reqString(obj, "direction", context);
  if (direction !== "upload" && direction !== "download") {
    throw new Error(`${context}: invalid direction "${direction}"`);
  }
  if (!Array.isArray(obj.items)) throw new Error(`${context}: missing required array "items"`);
  if (obj.items.length > MAX_CONFLICT_ITEMS) throw new Error(`${context}: too many items`);
  const items: TransferConflictCheckItem[] = obj.items.map((raw: unknown) => {
    const item = asRecord(raw, context);
    return { source: reqString(item, "source", context), target: reqString(item, "target", context) };
  });
  return { sessionId: reqString(obj, "sessionId", context), direction, items };
}

export function parseFolderRequest(payload: unknown, context: string): TransferFolderRequest {
  const obj = asRecord(payload, context);
  return {
    sessionId: reqString(obj, "sessionId", context),
    localPath: reqString(obj, "localPath", context),
    remotePath: reqString(obj, "remotePath", context),
  };
}

export function registerTransferHandlers(): void {
  ipcMain.handle(IPC.transfer.upload, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transfer:upload");
    const transferId = transferManager.start(
      "upload",
      reqString(obj, "sessionId", "transfer:upload"),
      reqString(obj, "localPath", "transfer:upload"),
      reqString(obj, "remotePath", "transfer:upload"),
    );
    return { transferId };
  });

  ipcMain.handle(IPC.transfer.download, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transfer:download");
    const transferId = transferManager.start(
      "download",
      reqString(obj, "sessionId", "transfer:download"),
      reqString(obj, "localPath", "transfer:download"),
      reqString(obj, "remotePath", "transfer:download"),
    );
    return { transferId };
  });

  ipcMain.handle(IPC.transfer.cancel, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transfer:cancel");
    transferManager.cancel(reqString(obj, "transferId", "transfer:cancel"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.transfer.checkConflicts, async (_e, payload: unknown) =>
    checkTransferConflicts(parseCheckConflictsRequest(payload), (id) => sessionManager.get(id)),
  );

  ipcMain.handle(IPC.transfer.uploadFolder, async (_e, payload: unknown) =>
    folderTransferService.upload(parseFolderRequest(payload, "transfer:uploadFolder")),
  );

  ipcMain.handle(IPC.transfer.downloadFolder, async (_e, payload: unknown) =>
    folderTransferService.download(parseFolderRequest(payload, "transfer:downloadFolder")),
  );
}
