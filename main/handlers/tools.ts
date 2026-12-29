/**
 * IPC handlers for the Tools tab: port and network scans (run in the
 * background, reported through tools:*:progress / tools:scan:done events)
 * and local folder comparison.
 */
import { ipcMain } from "electron";

import { asRecord, reqString } from "./validate.js";
import { applyFolderCompare, compareFolders, diffFolderFile } from "../services/tools/folder-compare.js";
import { localNetworks } from "../services/tools/network-scan.js";
import { readCrontab, runnerFor, writeCrontab } from "../services/tools/cron-service.js";
import { homebrewService } from "../services/tools/homebrew.js";
import { scanService } from "../services/tools/scan-service.js";
import { deleteSshKey, generateSshKey, importSshKey, listSshKeys, updateSshKey } from "../services/ssh-key-manager.js";
import { remoteLogService } from "../services/tools/remote-log.js";
import { sessionManager } from "../services/session-manager.js";
import { sessionOwnership } from "../services/session-ownership.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { BrewAction, BrewKind, CronTarget } from "@shared/ipc-contract";

function coerceCronTarget(value: unknown, context: string): CronTarget {
  const obj = asRecord(value, context);
  if (obj.kind === "local") return { kind: "local" };
  if (obj.kind === "session") return { kind: "session", sessionId: reqString(obj, "sessionId", context) };
  throw new Error(`${context}: invalid target`);
}

const BREW_ACTIONS: BrewAction[] = ["install", "upgrade", "uninstall"];
const BREW_KINDS: BrewKind[] = ["formula", "cask"];

export function registerToolHandlers(): void {
  sessionManager.addTeardownHook((sessionId) => remoteLogService.cancelForSession(sessionId));
  ipcMain.handle(IPC.tools.sshKeysList, async () => listSshKeys());

  ipcMain.handle(IPC.tools.sshKeysGenerate, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "sshKeys:generate");
    const type = reqString(obj, "type", "sshKeys:generate");
    if (type !== "ed25519" && type !== "rsa") throw new Error("sshKeys:generate: invalid key type");
    return generateSshKey({
      name: reqString(obj, "name", "sshKeys:generate"),
      type,
      bits: typeof obj.bits === "number" ? obj.bits : undefined,
      comment: typeof obj.comment === "string" ? obj.comment : undefined,
      passphrase: typeof obj.passphrase === "string" ? obj.passphrase : undefined,
      tags: Array.isArray(obj.tags) ? obj.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
    });
  });

  ipcMain.handle(IPC.tools.sshKeysImport, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "sshKeys:import");
    return importSshKey({
      sourcePath: reqString(obj, "sourcePath", "sshKeys:import"),
      name: reqString(obj, "name", "sshKeys:import"),
      passphrase: typeof obj.passphrase === "string" ? obj.passphrase : undefined,
      tags: Array.isArray(obj.tags) ? obj.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
    });
  });

  ipcMain.handle(IPC.tools.sshKeysUpdate, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "sshKeys:update");
    return updateSshKey({
      id: reqString(obj, "id", "sshKeys:update"),
      name: typeof obj.name === "string" ? obj.name : undefined,
      tags: Array.isArray(obj.tags) ? obj.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
    });
  });

  ipcMain.handle(IPC.tools.sshKeysDelete, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "sshKeys:delete");
    return deleteSshKey(reqString(obj, "id", "sshKeys:delete"));
  });

  ipcMain.handle(IPC.tools.portScanStart, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:portScan:start");
    const timeoutMs = typeof obj.timeoutMs === "number" && obj.timeoutMs > 0 ? obj.timeoutMs : undefined;
    return scanService.startPortScan(
      reqString(obj, "host", "tools:portScan:start"),
      reqString(obj, "ports", "tools:portScan:start"),
      timeoutMs,
    );
  });

  ipcMain.handle(IPC.tools.networkScanStart, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:networkScan:start");
    return scanService.startNetworkScan(reqString(obj, "cidr", "tools:networkScan:start"));
  });

  ipcMain.handle(IPC.tools.cancelScan, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:scan:cancel");
    scanService.cancel(reqString(obj, "scanId", "tools:scan:cancel"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.tools.localNetworks, async () => localNetworks());

  ipcMain.handle(IPC.tools.cronRead, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:cron:read");
    return readCrontab(runnerFor(coerceCronTarget(obj.target, "tools:cron:read.target")));
  });

  ipcMain.handle(IPC.tools.cronWrite, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:cron:write");
    if (typeof obj.text !== "string" || typeof obj.expected !== "string") {
      throw new Error("tools:cron:write: text and expected must be strings");
    }
    return writeCrontab(runnerFor(coerceCronTarget(obj.target, "tools:cron:write.target")), obj.text, obj.expected);
  });

  ipcMain.handle(IPC.tools.logStart, async (event, payload: unknown) => {
    const obj = asRecord(payload, "tools:log:start");
    const target = coerceCronTarget(obj.target, "tools:log:start.target");
    const path = reqString(obj, "path", "tools:log:start");
    const followId = reqString(obj, "followId", "tools:log:start");
    if (target.kind === "session" && !sessionOwnership.isOwnedBy(target.sessionId, event.sender.id)) {
      throw new Error("This window does not own the selected session.");
    }
    return remoteLogService.start(target, path, followId, event.sender);
  });

  ipcMain.handle(IPC.tools.logPause, async (event, payload: unknown) => {
    const obj = asRecord(payload, "tools:log:pause");
    remoteLogService.pause(reqString(obj, "followId", "tools:log:pause"), obj.paused === true, event.sender.id);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.tools.logCancel, async (event, payload: unknown) => {
    const obj = asRecord(payload, "tools:log:cancel");
    remoteLogService.cancel(reqString(obj, "followId", "tools:log:cancel"), event.sender.id);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.tools.brewStatus, async () => homebrewService.status());

  ipcMain.handle(IPC.tools.brewInstalled, async () => homebrewService.listInstalled());

  ipcMain.handle(IPC.tools.brewSearch, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:brew:search");
    return homebrewService.search(reqString(obj, "query", "tools:brew:search"));
  });

  ipcMain.handle(IPC.tools.brewStart, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:brew:start");
    const action = reqString(obj, "action", "tools:brew:start") as BrewAction;
    const kind = reqString(obj, "kind", "tools:brew:start") as BrewKind;
    if (!BREW_ACTIONS.includes(action)) throw new Error(`tools:brew:start: invalid action "${action}"`);
    if (!BREW_KINDS.includes(kind)) throw new Error(`tools:brew:start: invalid kind "${kind}"`);
    const names = Array.isArray(obj.names) ? obj.names.filter((n): n is string => typeof n === "string") : [];
    return { jobId: await homebrewService.start(action, kind, names) };
  });

  ipcMain.handle(IPC.tools.brewCancel, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:brew:cancel");
    homebrewService.cancel(reqString(obj, "jobId", "tools:brew:cancel"));
    return { ok: true as const };
  });

  ipcMain.handle(IPC.tools.folderCompare, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:folderCompare");
    return compareFolders(
      reqString(obj, "left", "tools:folderCompare"),
      reqString(obj, "right", "tools:folderCompare"),
    );
  });

  ipcMain.handle(IPC.tools.folderCompareDiff, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:folderCompareDiff");
    return diffFolderFile({
      leftRoot: reqString(obj, "leftRoot", "tools:folderCompareDiff"),
      rightRoot: reqString(obj, "rightRoot", "tools:folderCompareDiff"),
      relPath: reqString(obj, "relPath", "tools:folderCompareDiff"),
    });
  });

  ipcMain.handle(IPC.tools.folderCompareApply, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "tools:folderCompareApply");
    const direction = obj.direction;
    if (direction !== "left-to-right" && direction !== "right-to-left") {
      throw new Error("tools:folderCompareApply: invalid copy direction");
    }
    const stamp = (value: unknown, name: string): never => {
      throw new Error(`tools:folderCompareApply: invalid ${name}`);
    };
    const coerceStamp = (value: unknown, name: string) => {
      if (value === null) return null;
      if (
        typeof value !== "object" ||
        typeof (value as { size?: unknown }).size !== "number" ||
        typeof (value as { mtime?: unknown }).mtime !== "number" ||
        (value as { isDir?: unknown }).isDir !== false
      ) {
        stamp(value, name);
      }
      return value as never;
    };
    return applyFolderCompare({
      leftRoot: reqString(obj, "leftRoot", "tools:folderCompareApply"),
      rightRoot: reqString(obj, "rightRoot", "tools:folderCompareApply"),
      relPath: reqString(obj, "relPath", "tools:folderCompareApply"),
      direction,
      expectedSource: coerceStamp(obj.expectedSource, "expectedSource"),
      expectedDestination: coerceStamp(obj.expectedDestination, "expectedDestination"),
      expectedSourceVersion: reqString(obj, "expectedSourceVersion", "tools:folderCompareApply"),
      expectedDestinationVersion: reqString(obj, "expectedDestinationVersion", "tools:folderCompareApply"),
    });
  });
}
