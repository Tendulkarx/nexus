/**
 * Tells the user — once, without blocking anything — that a data file was
 * unreadable and has been set aside. Loaded lazily by data-store.ts on the
 * first recovery so the store itself never touches Electron's dialog API.
 * Several stores recovering at launch are reported together in one dialog.
 */
import { app, dialog } from "electron";

import { logger } from "../logger.js";

import type { DataStoreRecovery } from "./data-store.js";

const pending: DataStoreRecovery[] = [];
const reported = new Set<string>();
let scheduled = false;

export function describeRecoveries(recoveries: readonly DataStoreRecovery[]): string {
  return recoveries
    .map((r) =>
      r.backupPath
        ? `• ${r.filename} couldn't be read, so Nexus started it afresh. The old file was kept as:\n  ${r.backupPath}`
        : `• ${r.filename} couldn't be read and couldn't be moved aside, so Nexus won't save changes to it this session:\n  ${r.filePath}`,
    )
    .join("\n\n");
}

export function showRecoveryNotice(recovery: DataStoreRecovery): void {
  if (reported.has(recovery.filePath)) return;
  reported.add(recovery.filePath);
  pending.push(recovery);
  if (scheduled) return;
  scheduled = true;
  const show = () => {
    // Let stores that load at the same moment join the same dialog.
    setTimeout(() => {
      scheduled = false;
      const batch = pending.splice(0);
      if (batch.length === 0 || typeof dialog?.showMessageBox !== "function") return;
      void dialog
        .showMessageBox({
          type: "warning",
          message: batch.length === 1 ? "A Nexus data file was damaged" : "Some Nexus data files were damaged",
          detail: `${describeRecoveries(batch)}\n\nIf something you saved is missing, the kept copy still holds it.`,
          buttons: ["OK"],
        })
        .catch((err) => logger.warn("data-store", "Recovery dialog failed", err));
    }, 500);
  };
  if (typeof app?.whenReady === "function") void app.whenReady().then(show);
  else show();
}
