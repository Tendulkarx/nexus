import { describe, it, expect } from "vitest";

import { canReopen, needsPasswordPrompt, reconnectDelayMs } from "./reconnect-policy.js";

describe("reconnectDelayMs", () => {
  it("backs off 1, 2, 5, 10, 30 s and then stops", () => {
    expect([0, 1, 2, 3, 4].map(reconnectDelayMs)).toEqual([1000, 2000, 5000, 10000, 30000]);
    expect(reconnectDelayMs(5)).toBeNull();
  });
});

describe("canReopen", () => {
  it("reopens local shells and saved profiles, not Quick Connect sessions", () => {
    expect(canReopen({ protocol: "local", profileId: null })).toBe(true);
    expect(canReopen({ protocol: "ssh", profileId: "p1" })).toBe(true);
    expect(canReopen({ protocol: "ssh", profileId: null })).toBe(false);
    expect(canReopen({ protocol: "sftp" })).toBe(false);
  });
});

describe("needsPasswordPrompt", () => {
  it("asks only for password sign-in with nothing saved", () => {
    expect(needsPasswordPrompt({ hasSecret: false, authType: "password", protocol: "ssh" })).toBe(true);
    expect(needsPasswordPrompt({ hasSecret: true, authType: "password", protocol: "ssh" })).toBe(false);
    expect(needsPasswordPrompt({ hasSecret: false, authType: "key", protocol: "ssh" })).toBe(false);
    expect(needsPasswordPrompt({ hasSecret: false, authType: "agent", protocol: "sftp" })).toBe(false);
  });

  it("never asks for protocols that log in their own way", () => {
    for (const protocol of ["vnc", "telnet", "serial"] as const) {
      expect(needsPasswordPrompt({ hasSecret: false, authType: "password", protocol })).toBe(false);
    }
  });
});
