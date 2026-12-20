import { describe, it, expect } from "vitest";

import { DEFAULT_HIGHLIGHT_RULES } from "@shared/preferences";

import { compileRules, findHighlights, lineMatchesAny, splitIntoRuns } from "./highlighter.js";

const rules = compileRules(DEFAULT_HIGHLIGHT_RULES);
const colored = (text: string) =>
  findHighlights(text, rules).map((m) => [text.slice(m.start, m.end), m.color] as const);

describe("findHighlights", () => {
  it("colours errors, warnings, successes and addresses with the default rules", () => {
    expect(colored("nginx: [warn] conflicting server name; 10.0.10.11:443 FAILED, then OK")).toEqual([
      ["FAILED", "#ff5555"],
      ["warn", "#f1fa8c"],
      ["OK", "#50fa7b"],
      ["10.0.10.11:443", "#8be9fd"],
    ]);
  });

  it("only matches whole words", () => {
    expect(colored("terrors okay tokens")).toEqual([]);
  });

  it("finds every occurrence and survives repeated calls (global regex state)", () => {
    expect(colored("error error")).toHaveLength(2);
    expect(colored("error error")).toHaveLength(2);
  });

  it("skips a rule that fails to compile", () => {
    expect(compileRules([{ pattern: "(", color: "#ffffff" }])).toEqual([]);
  });
});

describe("lineMatchesAny", () => {
  it("agrees with findHighlights on whether a line needs work", () => {
    for (const text of ["all quiet here", "connection refused: ERROR 42", "", "terrors okay", "10.1.2.3"]) {
      expect(lineMatchesAny(text, rules)).toBe(findHighlights(text, rules).length > 0);
    }
  });

  it("ignores empty matches and leaves the regexes reusable", () => {
    const empty = compileRules([{ pattern: "x*", color: "#fff" }]);
    expect(lineMatchesAny("abc", empty)).toBe(false);
    expect(lineMatchesAny("axc", empty)).toBe(true);
    expect(lineMatchesAny("error", rules)).toBe(true);
    expect(lineMatchesAny("error", rules)).toBe(true);
  });
});

describe("splitIntoRuns", () => {
  // A 4-column terminal: "abcdefg" wraps after "abcd".
  const cells = [..."abcdefg"].map((_, i) => ({ row: 10 + Math.floor(i / 4), col: i % 4 }));

  it("keeps a match on one row as one run", () => {
    expect(splitIntoRuns(cells, 1, 3)).toEqual([{ row: 10, col: 1, width: 2 }]);
  });

  it("splits a match that wraps onto the next row", () => {
    expect(splitIntoRuns(cells, 2, 6)).toEqual([
      { row: 10, col: 2, width: 2 },
      { row: 11, col: 0, width: 2 },
    ]);
  });

  it("handles wide characters spanning two columns", () => {
    // "a界b": 界 occupies cols 1-2, so b is at col 3.
    const wide = [
      { row: 0, col: 0 },
      { row: 0, col: 1 },
      { row: 0, col: 3 },
    ];
    expect(splitIntoRuns(wide, 1, 3)).toEqual([{ row: 0, col: 1, width: 3 }]);
  });

  it("returns nothing for a match outside the cell map", () => {
    expect(splitIntoRuns(cells, 20, 22)).toEqual([]);
  });
});
