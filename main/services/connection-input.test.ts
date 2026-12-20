import { describe, it, expect } from "vitest";

import { coerceConnectionInput, coerceConnectionPatch, isValidHost } from "./connection-input.js";

const base = { name: "Prod", protocol: "ssh", host: "example.com", port: 22, username: "root", authType: "password" };

describe("coerceConnectionInput", () => {
  it("accepts a valid profile and fills defaults", () => {
    expect(coerceConnectionInput(base, "t")).toMatchObject({
      name: "Prod",
      protocol: "ssh",
      host: "example.com",
      port: 22,
      tags: [],
      jumpHost: null,
      agentForward: false,
    });
  });

  it("rejects unknown protocols and auth types", () => {
    expect(() => coerceConnectionInput({ ...base, protocol: "gopher" }, "t")).toThrow(/protocol/);
    expect(() => coerceConnectionInput({ ...base, authType: "magic" }, "t")).toThrow(/authType/);
  });

  it("rejects hosts that could be read as command-line options or contain whitespace", () => {
    expect(() => coerceConnectionInput({ ...base, host: "-oProxyCommand=x" }, "t")).toThrow(/host/);
    expect(() => coerceConnectionInput({ ...base, host: "a b" }, "t")).toThrow(/host/);
    expect(() => coerceConnectionInput({ ...base, jumpHost: { ...base, host: "-x" } }, "t")).toThrow(/host/);
  });

  it("bounds ports, but lets serial profiles keep a baud rate there", () => {
    expect(() => coerceConnectionInput({ ...base, port: 70000 }, "t")).toThrow(/port/);
    expect(() => coerceConnectionInput({ ...base, port: -1 }, "t")).toThrow(/port/);
    expect(coerceConnectionInput({ ...base, port: "22" }, "t").port).toBe(0);
    expect(coerceConnectionInput({ ...base, protocol: "serial", host: "/dev/cu.usb", port: 115200 }, "t").port).toBe(
      115200,
    );
  });

  it("requires a name unless told otherwise (inline quick connect)", () => {
    const { name: _name, ...noName } = base;
    expect(() => coerceConnectionInput(noName, "t")).toThrow(/name/);
    expect(coerceConnectionInput(noName, "t", { requireName: false }).name).toBe("");
  });
});

describe("coerceConnectionPatch", () => {
  it("validates a changed host", () => {
    expect(() => coerceConnectionPatch({ host: "-bad" }, "t")).toThrow(/host/);
    expect(coerceConnectionPatch({ host: "ok.example" }, "t")).toEqual({ host: "ok.example" });
  });
});

describe("isValidHost", () => {
  it("allows names, addresses and device paths", () => {
    for (const host of ["example.com", "10.0.0.1", "::1", "/dev/cu.usbserial-1"]) expect(isValidHost(host)).toBe(true);
  });
});

describe("agent sign-in", () => {
  it("accepts authType agent with no secret or key file, for the profile and its jump host", () => {
    const result = coerceConnectionInput({ ...base, authType: "agent", jumpHost: { ...base, authType: "agent" } }, "t");
    expect(result).toMatchObject({ authType: "agent", privateKeyPath: null, secret: undefined });
    expect(result.jumpHost).toMatchObject({ authType: "agent", privateKeyPath: null, secret: undefined });
  });

  it("lets a patch switch to agent", () => {
    expect(coerceConnectionPatch({ authType: "agent" }, "t")).toEqual({ authType: "agent" });
  });
});
