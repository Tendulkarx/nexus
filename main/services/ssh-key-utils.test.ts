import { describe, expect, it } from "vitest";

import { isManagedKeyPath, parseSshKeyFingerprint, sanitizeSshKeyName, uniqueSshKeyBase } from "./ssh-key-utils.js";

describe("SSH key utilities", () => {
  it("sanitizes names for filesystem use", () => {
    expect(sanitizeSshKeyName("  Work / Deploy  ")).toBe("Work-Deploy");
    expect(sanitizeSshKeyName("../../secret")).toBe("secret");
  });

  it("adds collision suffixes", () => {
    const existing = new Set(["work", "work-2"]);
    expect(uniqueSshKeyBase("work", (candidate) => existing.has(candidate))).toBe("work-3");
  });

  it("parses an OpenSSH fingerprint", () => {
    expect(parseSshKeyFingerprint("256 SHA256:abc123 work (ED25519)\n")).toBe("SHA256:abc123");
  });

  it("only accepts paths inside the managed directory", () => {
    expect(isManagedKeyPath("/Users/test/.ssh/nexus/work", "/Users/test/.ssh/nexus")).toBe(true);
    expect(isManagedKeyPath("/Users/test/.ssh/work", "/Users/test/.ssh/nexus")).toBe(false);
  });
});
