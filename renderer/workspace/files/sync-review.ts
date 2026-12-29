/** What the sync dialog's plan adds up to once conflicts have choices, and what a finished run left undone. Pure. */
import { friendlyFsError } from "@shared/error-message";
import type {
  SyncExecuteResult,
  SyncPlanEntry,
  SyncResolution,
  SyncReviewedEntry,
  TransferFileStamp,
} from "@shared/ipc-contract";
import { formatBytes, formatFullDate } from "./file-format";

/** Conflict choices by relPath. One that isn't here is skipped: nothing is overwritten by default. */
export type SyncChoices = ReadonlyMap<string, SyncResolution>;

/** Entries the user selected from the preview. Conflicts with no choice remain skipped. */
export function selectedEntries(entries: readonly SyncPlanEntry[], selected: ReadonlySet<string>): SyncPlanEntry[] {
  return entries.filter((entry) => selected.has(entry.relPath));
}

export function choiceFor(choices: SyncChoices, relPath: string): SyncResolution {
  return choices.get(relPath) ?? "skip";
}

/** The whole plan with each conflict's choice filled in, for sync:execute. */
export function reviewedEntries(entries: readonly SyncPlanEntry[], choices: SyncChoices): SyncReviewedEntry[] {
  return entries.map((entry) =>
    entry.action === "conflict" ? { ...entry, resolution: choiceFor(choices, entry.relPath) } : entry,
  );
}

export interface PlanCounts {
  /** Entries that will run, resolved conflicts included. */
  actions: number;
  /** Conflicts left as they are. */
  skipped: number;
}

export function countPlan(entries: readonly SyncPlanEntry[], choices: SyncChoices): PlanCounts {
  const skipped = entries.filter((e) => e.action === "conflict" && choiceFor(choices, e.relPath) === "skip").length;
  return { actions: entries.length - skipped, skipped };
}

/** Replacements and deletions require a separate confirmation after preview. */
export function countDestructive(entries: readonly SyncPlanEntry[], choices: SyncChoices): number {
  return entries.filter((entry) => {
    if (entry.action === "upload") return entry.remote !== null;
    if (entry.action === "download") return entry.local !== null;
    if (entry.action === "conflict") {
      const resolution = choiceFor(choices, entry.relPath);
      return resolution === "local" ? entry.remote !== null : resolution === "remote" && entry.local !== null;
    }
    return entry.action === "delete-local" || entry.action === "delete-remote";
  }).length;
}

/** Why a mirroring download from an FTP server deletes nothing here. */
export function keptLocalNote(count: number): string {
  const [files, they, them] = count === 1 ? ["1 file is", "It", "it"] : [`${count} files are`, "They", "them"];
  return `${files} only on this Mac. ${they} won't be deleted: an FTP server can leave files out of its listings, so Nexus can't be sure the server doesn't have ${them}. Delete ${them} yourself after checking, or sync over SFTP.`;
}

export function describeSide(stamp: TransferFileStamp | null): string {
  if (!stamp) return "none";
  return `${formatBytes(stamp.size)}, ${stamp.mtime ? formatFullDate(stamp.mtime) : "date unknown"}`;
}

export interface LeftoverRow {
  relPath: string;
  status: "failed" | "changed" | "skipped";
  message: string;
}

/** Every entry that wasn't carried out, problems first. */
export function leftoverRows(result: SyncExecuteResult): LeftoverRow[] {
  const byPath = (a: LeftoverRow, b: LeftoverRow) => a.relPath.localeCompare(b.relPath);
  const failed = result.failed.map(
    (f): LeftoverRow => ({
      relPath: f.relPath,
      status: f.stale ? "changed" : "failed",
      message: friendlyFsError(f.message).title,
    }),
  );
  const skipped = result.skipped.map(
    (s): LeftoverRow => ({
      relPath: s.relPath,
      status: "skipped",
      message: s.reason === "chosen" ? "You chose to skip this conflict." : "The sync was stopped before this finished.",
    }),
  );
  return [...failed.sort(byPath), ...skipped.sort(byPath)];
}

/** "Sync stopped: 3 of 5 done, 1 failed, 2 skipped". `completed` counts failures, so they come off. */
export function resultHeadline(result: SyncExecuteResult): string {
  const parts = [`${result.completed - result.failed.length} of ${result.total} done`];
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);
  if (result.skipped.length > 0) parts.push(`${result.skipped.length} skipped`);
  return `Sync ${result.canceled ? "stopped" : "finished"}: ${parts.join(", ")}`;
}
