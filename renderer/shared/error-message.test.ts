import { describe, expect, it } from "vitest";

import { errorMessage, friendlyFsError } from "./error-message";

describe("errorMessage", () => {
  it("strips Electron's IPC wrapper", () => {
    const err = new Error("Error invoking remote method 'remote:list': Error: boom happened");
    expect(errorMessage(err)).toBe("boom happened");
  });
  it("handles strings and empty values", () => {
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(undefined)).toBe("Something went wrong");
  });
});

describe("friendlyFsError", () => {
  it("maps common codes", () => {
    expect(friendlyFsError(new Error("EACCES: permission denied, scandir '/root'")).kind).toBe("permission");
    expect(friendlyFsError(new Error("ENOENT: no such file or directory")).kind).toBe("not-found");
    expect(friendlyFsError(new Error("Session not found: abc")).kind).toBe("disconnected");
  });
  it("falls back to the stripped message", () => {
    expect(friendlyFsError(new Error("Error invoking remote method 'x': Error: odd")).title).toBe("odd");
  });
});
