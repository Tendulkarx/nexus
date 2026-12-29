export interface TextDiffHunk {
  baseStart: number;
  baseEnd: number;
  sideStart: number;
  sideEnd: number;
  baseLines: string[];
  sideLines: string[];
}

export interface MergeConflict {
  start: number;
  end: number;
  base: string[];
  left: string[];
  right: string[];
}

export interface ThreeWayMergeResult {
  text: string;
  conflicts: MergeConflict[];
}

function textLines(text: string): string[] {
  return text === "" ? [] : text.split(/\r\n|\n|\r/);
}

function lineSeparator(text: string): "\n" | "\r\n" | "\r" {
  return text.includes("\r\n") ? "\r\n" : text.includes("\r") ? "\r" : "\n";
}

/** Longest-common-subsequence edit hunks, kept as a pure and testable primitive. */
export function diffLines(base: string, side: string): TextDiffHunk[] {
  const a = textLines(base);
  const b = textLines(side);
  const n = a.length;
  const m = b.length;

  // Avoid quadratic allocations for pasted logs or generated files. Keep exact
  // LCS results for normal-sized text and retain prefix/suffix-only hunks for
  // unusually large inputs rather than risking renderer memory exhaustion.
  if (n * m > 4_000_000) {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
    let suffix = 0;
    while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
    if (prefix === n && m === n) return [];
    const baseEnd = n - suffix;
    const sideEnd = m - suffix;
    if (prefix === baseEnd && prefix === sideEnd) return [];
    return [
      {
        baseStart: prefix,
        baseEnd,
        sideStart: prefix,
        sideEnd,
        baseLines: a.slice(prefix, baseEnd),
        sideLines: b.slice(prefix, sideEnd),
      },
    ];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  type Pending = { aStart: number; bStart: number; aEnd: number; bEnd: number };
  const hunks: Pending[] = [];
  let i = 0;
  let j = 0;
  let hunkStartA = 0;
  let hunkStartB = 0;
  let inChange = false;

  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      if (inChange) {
        hunks.push({ aStart: hunkStartA, bStart: hunkStartB, aEnd: i, bEnd: j });
        inChange = false;
      }
      i++;
      j++;
    } else {
      if (!inChange) {
        hunkStartA = i;
        hunkStartB = j;
        inChange = true;
      }
      if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) j++;
      else i++;
    }
  }
  if (inChange) hunks.push({ aStart: hunkStartA, bStart: hunkStartB, aEnd: i, bEnd: j });

  return hunks.map((h) => ({
    baseStart: h.aStart,
    baseEnd: h.aEnd,
    sideStart: h.bStart,
    sideEnd: h.bEnd,
    baseLines: a.slice(h.aStart, h.aEnd),
    sideLines: b.slice(h.bStart, h.bEnd),
  }));
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

function overlaps(a: TextDiffHunk, b: TextDiffHunk): boolean {
  const aInsert = a.baseStart === a.baseEnd;
  const bInsert = b.baseStart === b.baseEnd;
  if (aInsert && bInsert) return a.baseStart === b.baseStart;
  if (aInsert) return a.baseStart >= b.baseStart && a.baseStart < b.baseEnd;
  if (bInsert) return b.baseStart >= a.baseStart && b.baseStart < a.baseEnd;
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

function project(base: string[], start: number, end: number, hunks: TextDiffHunk[]): string[] {
  const result: string[] = [];
  let cursor = start;
  for (const hunk of hunks) {
    result.push(...base.slice(cursor, hunk.baseStart), ...hunk.sideLines);
    cursor = hunk.baseEnd;
  }
  result.push(...base.slice(cursor, end));
  return result;
}

/**
 * Three-way line merge with an explicit conflict for overlapping, unequal edits.
 * Non-overlapping edits are combined automatically; conflicts are never guessed.
 */
export function mergeThreeWay(base: string, left: string, right: string): ThreeWayMergeResult {
  const baseLines = textLines(base);
  const separator = lineSeparator(base);
  const leftHunks = diffLines(base, left);
  const rightHunks = diffLines(base, right);
  const result: string[] = [];
  const conflicts: MergeConflict[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;

  while (li < leftHunks.length || ri < rightHunks.length) {
    const leftGroup: TextDiffHunk[] = [];
    const rightGroup: TextDiffHunk[] = [];
    const l = leftHunks[li];
    const r = rightHunks[ri];
    if (l && (!r || l.baseStart <= r.baseStart)) leftGroup.push(leftHunks[li++]!);
    else rightGroup.push(rightHunks[ri++]!);
    let grew = true;
    while (grew) {
      grew = false;
      if (leftHunks[li] && rightGroup.some((h) => overlaps(leftHunks[li]!, h))) {
        leftGroup.push(leftHunks[li++]!);
        grew = true;
      }
      if (rightHunks[ri] && leftGroup.some((h) => overlaps(rightHunks[ri]!, h))) {
        rightGroup.push(rightHunks[ri++]!);
        grew = true;
      }
    }
    const group = [...leftGroup, ...rightGroup];
    const start = Math.min(...group.map((h) => h.baseStart));
    const end = Math.max(...group.map((h) => h.baseEnd));
    result.push(...baseLines.slice(cursor, start));
    const left = project(baseLines, start, end, leftGroup);
    const right = project(baseLines, start, end, rightGroup);
    if (!leftGroup.length) result.push(...right);
    else if (!rightGroup.length || sameLines(left, right)) result.push(...left);
    else {
      const startInResult = result.length;
      conflicts.push({
        start: startInResult,
        end: startInResult + left.length,
        base: baseLines.slice(start, end),
        left,
        right,
      });
      result.push(...left);
    }
    cursor = end;
  }
  if (cursor < baseLines.length) result.push(...baseLines.slice(cursor));

  return { text: result.join(separator), conflicts };
}

export type ConflictResolution = "base" | "left" | "right";

/** Applies explicit choices to conflict ranges produced in mergeThreeWay(). */
export function resolveMergeConflicts(merged: ThreeWayMergeResult, resolutions: readonly ConflictResolution[]): string {
  const lines = merged.text === "" ? [] : merged.text.split(/\r\n|\n|\r/);
  const separator = lineSeparator(merged.text);
  let offset = 0;
  for (let i = 0; i < merged.conflicts.length; i++) {
    const conflict = merged.conflicts[i]!;
    const resolution = resolutions[i] ?? "base";
    const replacement = resolution === "left" ? conflict.left : resolution === "right" ? conflict.right : conflict.base;
    const start = conflict.start + offset;
    const end = conflict.end + offset;
    lines.splice(start, end - start, ...replacement);
    offset += replacement.length - (end - start);
  }
  return lines.join(separator);
}
