/**
 * IPC handlers for file transfers. Start returns a transferId immediately;
 * the transfer may wait in its session's queue, and active/progress/done/error
 * stream back as events (see TransferManager).
 */
import * as fsp from "fs/promises";
import * as path from "path";

import { ipcMain, shell } from "electron";

import { asRecord, reqBool, reqNumber, reqString } from "./validate.js";
import { folderTransferService } from "../services/folder-transfer.js";
import { sessionManager } from "../services/session-manager.js";
import { checkTransferConflicts } from "../services/transfer-conflicts.js";
import { transferManager } from "../services/transfer-manager.js";
import { transferScheduler } from "../services/transfer-scheduler.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type {
  TransferCheckConflictsRequest,
  TransferConflictCheckItem,
  TransferFileStamp,
  TransferFolderRequest,
  TransferRetryRequest,
  TransferScheduleCreateRequest,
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
    replaceExisting: reqBool(obj, "replaceExisting", context),
  };
}

/** undefined (not checked) and null (nothing there) mean different things, so anything malformed is refused. */
export function parseExpectedDestination(value: unknown, context: string): TransferFileStamp | null | undefined {
  if (value === undefined || value === null) return value;
  const obj = asRecord(value, context);
  return {
    size: reqNumber(obj, "size", context),
    mtime: reqNumber(obj, "mtime", context),
    isDir: reqBool(obj, "isDir", context),
  };
}

export function parseTransferScheduleCreateRequest(payload: unknown): TransferScheduleCreateRequest {
  const context = "transferSchedule:create";
  const obj = asRecord(payload, context);
  const direction = reqString(obj, "direction", context);
  if (direction !== "upload" && direction !== "download") throw new Error(`${context}: invalid direction`);
  return {
    profileId: reqString(obj, "profileId", context),
    direction,
    localPath: reqString(obj, "localPath", context),
    remotePath: reqString(obj, "remotePath", context),
    runAt: reqNumber(obj, "runAt", context),
  };
}

/** Upper bound on transfers per retry or dismiss: a whole folder's worth. */
const MAX_TRANSFER_IDS = 50_000;

function parseTransferIds(obj: Record<string, unknown>, context: string): string[] {
  const ids = obj.transferIds;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
    throw new Error(`${context}: missing required array "transferIds"`);
  }
  if (ids.length > MAX_TRANSFER_IDS) throw new Error(`${context}: too many transfers`);
  return ids;
}

export function parseRetryRequest(payload: unknown): TransferRetryRequest {
  const context = "transfer:retry";
  const obj = asRecord(payload, context);
  const { resolution } = obj;
  if (resolution !== undefined && resolution !== "replace" && resolution !== "keepBoth") {
    throw new Error(`${context}: invalid resolution`);
  }
  return { transferIds: parseTransferIds(obj, context), sessionId: reqString(obj, "sessionId", context), resolution };
}

export function registerTransferHandlers(): void {
  ipcMain.handle(IPC.transfer.upload, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transfer:upload");
    const transferId = transferManager.start(
      "upload",
      reqString(obj, "sessionId", "transfer:upload"),
      reqString(obj, "localPath", "transfer:upload"),
      reqString(obj, "remotePath", "transfer:upload"),
      { expectedDestination: parseExpectedDestination(obj.expectedDestination, "transfer:upload") },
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
      { expectedDestination: parseExpectedDestination(obj.expectedDestination, "transfer:download") },
    );
    return { transferId };
  });

  ipcMain.handle(IPC.transfer.cancel, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transfer:cancel");
    transferManager.cancel(reqString(obj, "transferId", "transfer:cancel"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.transfer.list, async () => transferManager.list());

  ipcMain.handle(IPC.transfer.retry, async (_e, payload: unknown) => {
    const { transferIds, sessionId, resolution } = parseRetryRequest(payload);
    return transferManager.retry(transferIds, sessionId, resolution);
  });

  ipcMain.handle(IPC.transfer.dismiss, async (_e, payload: unknown) => {
    await transferManager.dismiss(parseTransferIds(asRecord(payload, "transfer:dismiss"), "transfer:dismiss"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.transfer.reveal, async (_e, payload: unknown) => {
    const localPath = reqString(asRecord(payload, "transfer:reveal"), "localPath", "transfer:reveal");
    if (!path.isAbsolute(localPath)) throw new Error("transfer:reveal: expected an absolute path");
    const target = await fsp.lstat(localPath).then(
      () => localPath,
      () => path.dirname(localPath),
    );
    await fsp.lstat(target);
    shell.showItemInFolder(target);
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

  ipcMain.handle(IPC.transferSchedule.list, async () => transferScheduler.list());

  ipcMain.handle(IPC.transferSchedule.create, async (_e, payload: unknown) =>
    transferScheduler.create(parseTransferScheduleCreateRequest(payload)),
  );

  ipcMain.handle(IPC.transferSchedule.cancel, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transferSchedule:cancel");
    await transferScheduler.cancel(reqString(obj, "scheduleId", "transferSchedule:cancel"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.transferSchedule.dismiss, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "transferSchedule:dismiss");
    const ids = obj.scheduleIds;
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
      throw new Error('transferSchedule:dismiss: missing required array "scheduleIds"');
    }
    if (ids.length > 1_000) throw new Error("transferSchedule:dismiss: too many schedules");
    await transferScheduler.dismiss(ids);
    return { ok: true as const };
  });
}
