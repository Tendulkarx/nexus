import { describe, expect, it } from "vitest";

import { generateHostKey, isUsableHostKey } from "./ssh-host-key.js";

describe("generateHostKey", () => {
  it("returns keys ssh2 can parse", () => {
    for (let i = 0; i < 50; i++) expect(isUsableHostKey(generateHostKey())).toBe(true);
  });

  it("retries past a malformed key", () => {
    const keys = ["bad", "bad", "good"];
    expect(
      generateHostKey(
        () => keys.shift()!,
        (k) => k === "good",
      ),
    ).toBe("good");
  });

  it("gives up rather than looping forever", () => {
    expect(() =>
      generateHostKey(
        () => "bad",
        () => false,
      ),
    ).toThrow(/usable SSH host key/);
  });

  it("rejects garbage", () => {
    expect(isUsableHostKey("not a key")).toBe(false);
  });
});
