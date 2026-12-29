export const REMOTE_LOG_MAX_LINES = 5000;
export const REMOTE_LOG_MAX_PENDING_CHARS = 64 * 1024;
export const REMOTE_LOG_MAX_LINE_CHARS = 8 * 1024;

export function matchesLogFilter(line: string, filter: string): boolean {
  const needle = filter.trim().toLocaleLowerCase();
  return needle === "" || line.toLocaleLowerCase().includes(needle);
}

export function appendLogChunk(
  existing: string[],
  pending: string,
  chunk: string,
  maxLines = REMOTE_LOG_MAX_LINES,
): { lines: string[]; pending: string } {
  const combined = pending + chunk;
  const complete = combined.split(/\r\n|\n|\r(?!$)/);
  let nextPending = complete.pop() ?? "";
  if (nextPending.length > REMOTE_LOG_MAX_PENDING_CHARS) {
    nextPending = nextPending.slice(-REMOTE_LOG_MAX_PENDING_CHARS);
  }
  const next = existing.concat(complete.map((line) => line.slice(-REMOTE_LOG_MAX_LINE_CHARS)));
  return {
    lines: next.length > maxLines ? next.slice(next.length - maxLines) : next,
    pending: nextPending,
  };
}

export function splitLogHighlight(line: string, highlight: string): string[] {
  const needle = highlight.trim();
  if (!needle) return [line];
  const parts: string[] = [];
  let start = 0;
  let index = line.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase(), start);
  while (index >= 0) {
    if (index > start) parts.push(line.slice(start, index));
    parts.push(line.slice(index, index + needle.length));
    start = index + needle.length;
    index = line.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase(), start);
  }
  if (start < line.length) parts.push(line.slice(start));
  return parts.length ? parts : [line];
}
