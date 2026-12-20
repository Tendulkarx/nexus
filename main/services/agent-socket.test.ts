import * as path from "path";

import { describe, expect, it, vi } from "vitest";

import { findAgentSocket, locateAgentSocket, NO_AGENT_MESSAGE, type AgentSocketDeps } from "./agent-socket.js";

const HOME = "/Users/tester";
const ONE_PASSWORD = path.join(HOME, "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock");

function deps(overrides: Partial<AgentSocketDeps> & { sockets?: string[] } = {}): AgentSocketDeps {
  const sockets = new Set(overrides.sockets ?? []);
  return {
    env: {},
    homeDir: HOME,
    launchctlGetenv: vi.fn(async () => null),
    isSocket: vi.fn(async (p: string) => sockets.has(p)),
    ...overrides,
  };
}

describe("locateAgentSocket", () => {
  it("uses $SSH_AUTH_SOCK first, without asking launchd", async () => {
    const d = deps({ env: { SSH_AUTH_SOCK: "/tmp/agent.1" }, sockets: ["/tmp/agent.1", ONE_PASSWORD] });
    expect(await locateAgentSocket(d)).toEqual({ path: "/tmp/agent.1", source: "environment" });
    expect(d.launchctlGetenv).not.toHaveBeenCalled();
  });

  it("falls back to launchctl getenv when the environment has none (a Finder-launched app)", async () => {
    const d = deps({
      launchctlGetenv: vi.fn(async () => "/private/tmp/launchd/Listeners\n"),
      sockets: ["/private/tmp/launchd/Listeners"],
    });
    expect(await locateAgentSocket(d)).toEqual({ path: "/private/tmp/launchd/Listeners", source: "launchd" });
  });

  it("skips a stale $SSH_AUTH_SOCK that isn't a socket any more", async () => {
    const d = deps({ env: { SSH_AUTH_SOCK: "/tmp/gone" }, sockets: [ONE_PASSWORD] });
    expect(await locateAgentSocket(d)).toEqual({ path: ONE_PASSWORD, source: "1password" });
  });

  it("uses the 1Password agent socket when nothing else is running", async () => {
    const d = deps({ sockets: [ONE_PASSWORD] });
    expect(await locateAgentSocket(d)).toEqual({ path: ONE_PASSWORD, source: "1password" });
  });

  it("returns null, and findAgentSocket throws the plain-English message, when there's no agent", async () => {
    const d = deps({ env: { SSH_AUTH_SOCK: "  " }, launchctlGetenv: vi.fn(async () => "/not/a/socket") });
    expect(await locateAgentSocket(d)).toBeNull();
    await expect(findAgentSocket(d)).rejects.toThrow(NO_AGENT_MESSAGE);
  });
});
