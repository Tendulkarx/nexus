import { describe, it, expect } from "vitest";

import { quickConnectProblem, splitHostInput, toQuickConnectInput } from "./quick-connect.js";

const draft = { protocol: "ssh" as const, host: "web-1", port: "22", username: "deploy" };

describe("quick connect", () => {
  it("needs a host and, except for Telnet, a username", () => {
    expect(quickConnectProblem({ ...draft, host: " " })).toBe("Enter a host");
    expect(quickConnectProblem({ ...draft, username: "" })).toBe("Enter a username");
    expect(quickConnectProblem({ ...draft, protocol: "telnet", username: "" })).toBeNull();
    expect(quickConnectProblem(draft)).toBeNull();
  });

  it("rejects ports out of range", () => {
    expect(quickConnectProblem({ ...draft, port: "70000" })).toMatch(/1–65535/);
    expect(quickConnectProblem({ ...draft, port: "abc" })).toMatch(/1–65535/);
    expect(quickConnectProblem({ ...draft, port: "" })).toBeNull();
  });

  it("builds an inline profile, falling back to the protocol's default port", () => {
    expect(toQuickConnectInput({ ...draft, protocol: "ftps", port: "" })).toMatchObject({
      name: "deploy@web-1",
      protocol: "ftps",
      port: 990,
      authType: "password",
    });
  });

  it("splits user@host:port typed into the host field", () => {
    expect(splitHostInput("deploy@web-1:2222")).toEqual({ host: "web-1", username: "deploy", port: "2222" });
    expect(splitHostInput("web-1")).toEqual({ host: "web-1", username: undefined, port: undefined });
    expect(splitHostInput("fe80::1")).toEqual({ host: "fe80::1", username: undefined, port: undefined });
  });
});
