import { describe, expect, it } from "vitest";

import {
  appendLogChunk,
  matchesLogFilter,
  REMOTE_LOG_MAX_LINE_CHARS,
  REMOTE_LOG_MAX_PENDING_CHARS,
  splitLogHighlight,
} from "./remote-log";

describe("remote log state", () => {
  it("matches filters case-insensitively and keeps an empty filter open", () => {
    expect(matchesLogFilter("ERROR: disk full", "error")).toBe(true);
    expect(matchesLogFilter("INFO: ready", "error")).toBe(false);
    expect(matchesLogFilter("INFO: ready", "")).toBe(true);
  });

  it("holds partial lines and bounds retained lines", () => {
    const first = appendLogChunk([], "", "one\npar");
    expect(first.lines).toEqual(["one"]);
    expect(first.pending).toBe("par");
    const second = appendLogChunk(first.lines, first.pending, "tial\nthree\n");
    expect(second.lines).toEqual(["one", "partial", "three"]);
    expect(second.pending).toBe("");

    const bounded = appendLogChunk(["a", "b"], "", "c\nd\ne\n", 3);
    expect(bounded.lines).toEqual(["c", "d", "e"]);
  });

  it("splits text into highlighted and normal parts without interpreting markup", () => {
    expect(splitLogHighlight("WARN WARN <b>", "warn")).toEqual(["WARN", " ", "WARN", " <b>"]);
  });

  it("bounds an unterminated partial line", () => {
    const huge = "x".repeat(REMOTE_LOG_MAX_PENDING_CHARS + 100);
    const result = appendLogChunk([], "", huge);
    expect(result.pending.length).toBe(REMOTE_LOG_MAX_PENDING_CHARS);
  });

  it("preserves CRLF across chunks without inserting a blank line", () => {
    const first = appendLogChunk([], "", "one\r");
    const second = appendLogChunk(first.lines, first.pending, "\ntwo\n");
    expect(second.lines).toEqual(["one", "two"]);
  });

  it("bounds completed lines as well as partial lines", () => {
    const result = appendLogChunk([], "", `${"x".repeat(REMOTE_LOG_MAX_LINE_CHARS + 100)}\n`);
    expect(result.lines[0]).toHaveLength(REMOTE_LOG_MAX_LINE_CHARS);
  });
});
