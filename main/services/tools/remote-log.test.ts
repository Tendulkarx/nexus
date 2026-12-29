import { describe, expect, it } from "vitest";

import { quotePosixShellArg, validateLogPath } from "./remote-log";

describe("remote log command safety", () => {
  it("quotes apostrophes and spaces as a single POSIX shell argument", () => {
    expect(quotePosixShellArg("/var/log/app user's.log")).toBe(`'/var/log/app user'"'"'s.log'`);
  });

  it("quotes shell metacharacters without executing them", () => {
    expect(quotePosixShellArg("/tmp/a; rm -rf /")).toBe(`'/tmp/a; rm -rf /'`);
  });

  it("rejects paths with line breaks or NUL bytes", () => {
    expect(() => validateLogPath("/tmp/log\nrm -rf /")).toThrow(/line breaks/);
    expect(() => validateLogPath("/tmp/log\0bad")).toThrow(/NUL/);
  });

  it("preserves legitimate leading and trailing spaces", () => {
    expect(validateLogPath("  /var/log/app.log  ")).toBe("  /var/log/app.log  ");
  });
});
