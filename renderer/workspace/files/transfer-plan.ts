/**
 * Turns "transfer these items into that folder" plus the destination's
 * existing names (transfer:checkConflicts) and the user's answers into the
 * final list of transfers: Replace keeps the target, Skip drops the item,
 * Keep Both renames it "name (2).ext". Pure, so it's unit tested;
 * transfer-flow.tsx does the IPC and shows the conflict sheet.
 */
import type { TransferConflict, TransferDirection } from "@shared/ipc-contract";

export type ConflictChoice = "replace" | "skip" | "keepBoth";

export interface TransferSource {
  /** Absolute path on the source side (local for uploads, remote for downloads). */
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
  mtime?: number;
}

export interface PlannedTransfer {
  source: TransferSource;
  /** Absolute path on the destination side. */
  target: string;
  /** The name it lands under (differs from source.name for Keep Both). */
  targetName: string;
}

export interface TransferRequest {
  sessionId: string;
  direction: TransferDirection;
  /** Destination folder (remote for uploads, local for downloads). */
  destDir: string;
  items: TransferSource[];
}

export function joinPath(base: string, name: string): string {
  return base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;
}

export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
}

/** Double extensions kept together, so "site.tar.gz" becomes "site (2).tar.gz". */
const COMPOUND_EXTENSIONS = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];

function splitName(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) return { stem: name, ext: "" };
  const lower = name.toLowerCase();
  const compound = COMPOUND_EXTENSIONS.find((e) => lower.endsWith(e) && lower.length > e.length);
  if (compound) return { stem: name.slice(0, -compound.length), ext: name.slice(-compound.length) };
  const dot = name.lastIndexOf(".");
  // ".bashrc" has no extension; neither does "name." (keep it as typed).
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/**
 * First "stem (n)ext" not in `taken` (compared case-insensitively, since macOS
 * and many servers' filesystems are). A name already ending in " (n)" counts on from n.
 */
export function keepBothName(name: string, taken: ReadonlySet<string>, isDir = false): string {
  const lowerTaken = new Set([...taken].map((t) => t.toLowerCase()));
  const { stem, ext } = splitName(name, isDir);
  const numbered = /^(.*) \((\d+)\)$/.exec(stem);
  const root = numbered ? numbered[1] : stem;
  let n = numbered ? Number(numbered[2]) + 1 : 2;
  for (;;) {
    const candidate = `${root} (${n})${ext}`;
    if (!lowerTaken.has(candidate.toLowerCase())) return candidate;
    n++;
  }
}

export interface ConflictDecision {
  /** Per conflicting target path. */
  choices: ReadonlyMap<string, ConflictChoice>;
  /** Used for any conflict without its own entry (the "Apply to all" answer). */
  fallback?: ConflictChoice;
}

/**
 * The transfers to start, in the original order. `taken` holds names already
 * in the destination folder beyond the conflicts themselves (e.g. its cached
 * listing), so Keep Both doesn't pick a name that exists.
 */
export function planTransfers(
  request: Pick<TransferRequest, "destDir" | "items">,
  conflicts: readonly TransferConflict[],
  decision: ConflictDecision,
  taken: Iterable<string> = [],
): PlannedTransfer[] {
  const conflictTargets = new Set(conflicts.map((c) => c.target));
  const names = new Set<string>(taken);
  for (const c of conflicts) names.add(baseName(c.target));
  // Items keeping their own name occupy it too.
  for (const item of request.items) {
    const target = joinPath(request.destDir, item.name);
    const choice = conflictTargets.has(target) ? (decision.choices.get(target) ?? decision.fallback ?? "skip") : null;
    if (choice === null || choice === "replace") names.add(item.name);
  }

  const plan: PlannedTransfer[] = [];
  for (const item of request.items) {
    const target = joinPath(request.destDir, item.name);
    if (!conflictTargets.has(target)) {
      plan.push({ source: item, target, targetName: item.name });
      continue;
    }
    const choice = decision.choices.get(target) ?? decision.fallback ?? "skip";
    if (choice === "skip") continue;
    if (choice === "replace") {
      plan.push({ source: item, target, targetName: item.name });
      continue;
    }
    const renamed = keepBothName(item.name, names, item.isDir);
    names.add(renamed);
    plan.push({ source: item, target: joinPath(request.destDir, renamed), targetName: renamed });
  }
  return plan;
}

/** Conflicts in the order of the items they belong to, each with its source item. */
export function pairConflicts(
  request: Pick<TransferRequest, "destDir" | "items">,
  conflicts: readonly TransferConflict[],
): Array<{ item: TransferSource; existing: TransferConflict }> {
  const byTarget = new Map(conflicts.map((c) => [c.target, c]));
  const pairs: Array<{ item: TransferSource; existing: TransferConflict }> = [];
  for (const item of request.items) {
    const existing = byTarget.get(joinPath(request.destDir, item.name));
    if (existing) pairs.push({ item, existing });
  }
  return pairs;
}
