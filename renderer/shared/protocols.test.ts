import { describe, it, expect } from "vitest";

import {
  PROTOCOLS,
  PROTOCOL_ORDER,
  needsPasswordPrompt,
  protocolInfo,
  protocolLabel,
  defaultPort,
} from "./protocols.js";
import type { Protocol } from "./ipc-contract.js";

const ALL: Protocol[] = ["sftp", "ftp", "ftps", "ssh", "rdp", "vnc", "mosh", "telnet", "serial"];

describe("protocol data", () => {
  it("describes every protocol exactly once", () => {
    expect(PROTOCOLS.map((p) => p.value).sort()).toEqual([...ALL].sort());
    expect([...PROTOCOL_ORDER].sort()).toEqual([...ALL].sort());
  });

  it("knows labels and default ports", () => {
    expect(protocolLabel("mosh")).toBe("Mosh");
    expect(defaultPort("ftps")).toBe(990);
    expect(defaultPort("serial")).toBe(115200);
  });

  it("falls back for an unknown protocol instead of throwing", () => {
    expect(protocolInfo("gopher")).toMatchObject({ label: "GOPHER", color: "secondary", icon: "server" });
  });
});

describe("needsPasswordPrompt", () => {
  const p = (protocol: Protocol, authType: "password" | "key" | "agent", hasSecret = false) => ({
    protocol,
    authType,
    hasSecret,
  });

  it("asks for a password profile with nothing saved", () => {
    expect(needsPasswordPrompt(p("ssh", "password"))).toBe(true);
    expect(needsPasswordPrompt(p("rdp", "password"))).toBe(true);
    expect(needsPasswordPrompt(p("ftp", "password"))).toBe(true);
  });

  it("doesn't ask when a password is saved", () => {
    expect(needsPasswordPrompt(p("ssh", "password", true))).toBe(false);
  });

  it("doesn't ask for key or SSH agent sign-in", () => {
    expect(needsPasswordPrompt(p("ssh", "key"))).toBe(false);
    expect(needsPasswordPrompt(p("sftp", "agent"))).toBe(false);
    expect(needsPasswordPrompt(p("mosh", "agent"))).toBe(false);
  });

  it("never asks for VNC, Telnet or serial, which sign in elsewhere", () => {
    expect(needsPasswordPrompt(p("vnc", "password"))).toBe(false);
    expect(needsPasswordPrompt(p("telnet", "password"))).toBe(false);
    expect(needsPasswordPrompt(p("serial", "password"))).toBe(false);
  });

  it("treats a stray key auth type on a non-SSH protocol as password", () => {
    expect(needsPasswordPrompt(p("rdp", "key"))).toBe(true);
  });
});
