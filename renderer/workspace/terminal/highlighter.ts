/**
 * Highlight rules (Settings › Highlighting): colours words like "error" or
 * IP addresses in terminal output.
 *
 * Nothing in the byte stream changes. Once a line is finished (the cursor has
 * moved below it), its text is matched against the rules and each match gets
 * an xterm decoration with a foreground colour. Lines are matched as logical
 * lines, so a word wrapped across two rows still matches. The alternate
 * screen (vim, htop, less) is left alone: full-screen apps colour themselves.
 *
 * Cost: each finished line is first tested as plain text
 * (translateToString, no per-cell objects); only lines with a match get the
 * cell map that places decorations, built with one reused IBufferCell. At
 * most ROWS_PER_FRAME rows are read per animation frame (the rest continue on
 * the next), and nothing is scanned while the pane is hidden.
 */
import type { IBufferCell, IBufferLine, IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";

import type { HighlightRule } from "@shared/preferences";

export interface CompiledRule {
  regex: RegExp;
  color: string;
}

export interface HighlightMatch {
  start: number;
  end: number;
  color: string;
}

export function compileRules(rules: HighlightRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    try {
      compiled.push({ regex: new RegExp(rule.pattern, "gi"), color: rule.color });
    } catch {
      // normalizePreferences already drops bad patterns; this only guards hand-edited files.
    }
  }
  return compiled;
}

/** Matches in `text`, as string offsets. Every rule runs; a later rule's colour wins where matches overlap. */
export function findHighlights(text: string, rules: CompiledRule[]): HighlightMatch[] {
  const matches: HighlightMatch[] = [];
  for (const { regex, color } of rules) {
    regex.lastIndex = 0;
    for (let m = regex.exec(text); m; m = regex.exec(text)) {
      if (m[0].length === 0) {
        regex.lastIndex++;
        continue;
      }
      matches.push({ start: m.index, end: m.index + m[0].length, color });
    }
  }
  return matches;
}

/** Whether any rule matches `text` at all: the cheap test run on every finished line. */
export function lineMatchesAny(text: string, rules: CompiledRule[]): boolean {
  for (const { regex } of rules) {
    regex.lastIndex = 0;
    for (let m = regex.exec(text); m; m = regex.exec(text)) {
      if (m[0].length > 0) return true;
      regex.lastIndex++;
    }
  }
  return false;
}

/** Most rows looked back over after a burst; a burst bigger than this (cat of a huge file) only gets its last rows coloured. */
const MAX_ROWS_PER_PASS = 2000;
/** Most rows read in one animation frame; a longer backlog continues on the next frame. */
export const ROWS_PER_FRAME = 300;

export interface CellPos {
  row: number;
  col: number;
}

export interface Run {
  row: number;
  col: number;
  width: number;
}

/** Splits the match [start, end) of a logical line's text into one run of cells per buffer row. */
export function splitIntoRuns(cells: CellPos[], start: number, end: number): Run[] {
  const runs: Run[] = [];
  let runStart = cells[start];
  if (!runStart) return runs;
  let prev = runStart;
  for (let k = start + 1; k <= end; k++) {
    const cell = k < end ? cells[k] : undefined;
    if (cell && cell.row === runStart.row) {
      prev = cell;
      continue;
    }
    runs.push({ row: runStart.row, col: runStart.col, width: prev.col - runStart.col + 1 });
    if (cell) runStart = prev = cell;
  }
  return runs;
}

/** The cell each UTF-16 unit of a logical line's text came from (matches translateToString(false)). */
function cellMap(lines: IBufferLine[], firstRow: number, scratch: { cell: IBufferCell | undefined }): CellPos[] {
  const cells: CellPos[] = [];
  lines.forEach((line, i) => {
    for (let col = 0; col < line.length; col++) {
      const cell = line.getCell(col, scratch.cell);
      if (!cell) continue;
      scratch.cell = cell;
      if (cell.getWidth() === 0) continue; // second half of a wide character
      const units = (cell.getChars() || " ").length;
      for (let u = 0; u < units; u++) cells.push({ row: firstRow + i, col });
    }
  });
  return cells;
}

export interface Highlighter extends IDisposable {
  /** Rules changed: clear every highlight and match the scrollback again. */
  refresh(): void;
  /** Hidden panes aren't scanned; showing one catches up on what arrived meanwhile. */
  setVisible(visible: boolean): void;
}

export function attachHighlighter(
  term: Terminal,
  getConfig: () => { enabled: boolean; rules: CompiledRule[] },
): Highlighter {
  let visible = true;
  const scratch: { cell: IBufferCell | undefined } = { cell: undefined };
  /** Marks the first row not matched yet; a marker so it follows the buffer as old lines are trimmed. */
  let next: IMarker | null = null;
  const decorations = new Set<IDecoration>();
  /** One marker per decorated row, shared by that row's decorations. */
  const rowMarkers = new Set<IMarker>();
  let frame = 0;

  const cursorRow = () => term.buffer.active.baseY + term.buffer.active.cursorY;

  function decorate(row: number, col: number, width: number, color: string, markers: Map<number, IMarker>) {
    let marker = markers.get(row);
    if (!marker) {
      marker = term.registerMarker(row - cursorRow());
      markers.set(row, marker);
      rowMarkers.add(marker);
      const added = marker;
      marker.onDispose(() => rowMarkers.delete(added));
    }
    const decoration = term.registerDecoration({ marker, x: col, width, foregroundColor: color, layer: "top" });
    if (!decoration) return;
    decorations.add(decoration);
    decoration.onDispose(() => decorations.delete(decoration));
  }

  function scan() {
    frame = 0;
    if (!visible) return;
    const buffer = term.buffer.active;
    const { enabled, rules } = getConfig();
    if (buffer.type === "alternate" || !enabled || rules.length === 0) return;
    const end = cursorRow();
    let row = next && !next.isDisposed ? next.line : 0;
    row = Math.max(row, end - MAX_ROWS_PER_PASS, 0);
    // Start on a logical line's first row.
    while (row > 0 && buffer.getLine(row)?.isWrapped) row--;

    const markers = new Map<number, IMarker>();
    const budgetEnd = row + ROWS_PER_FRAME;
    while (row < end && row < budgetEnd) {
      const lines: IBufferLine[] = [];
      let r = row;
      for (let line = buffer.getLine(r); line && (r === row || line.isWrapped); line = buffer.getLine(++r))
        lines.push(line);
      // The line continues onto the cursor's row: not finished yet.
      if (r > end) break;
      const text = lines.map((line) => line.translateToString(false)).join("");
      if (lineMatchesAny(text, rules)) {
        const cells = cellMap(lines, row, scratch);
        for (const match of findHighlights(text, rules)) {
          for (const run of splitIntoRuns(cells, match.start, match.end))
            decorate(run.row, run.col, run.width, match.color, markers);
        }
      }
      row = r;
    }
    next?.dispose();
    next = term.registerMarker(row - cursorRow());
    // Out of budget with finished lines left: carry on next frame.
    if (row < end && row >= budgetEnd) schedule();
  }

  function clear() {
    for (const d of [...decorations]) d.dispose();
    for (const m of [...rowMarkers]) m.dispose();
    next?.dispose();
    next = null;
  }

  function schedule() {
    if (!frame && visible) frame = requestAnimationFrame(scan);
  }
  const onParsed = term.onWriteParsed(schedule);

  return {
    refresh() {
      clear();
      schedule();
    },
    setVisible(v) {
      if (visible === v) return;
      visible = v;
      if (v) schedule();
      else if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    },
    dispose() {
      onParsed.dispose();
      if (frame) cancelAnimationFrame(frame);
      clear();
    },
  };
}
