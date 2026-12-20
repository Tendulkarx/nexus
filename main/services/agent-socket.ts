/**
 * Finds the SSH agent socket for authType "agent" and agent forwarding.
 *
 * Order: $SSH_AUTH_SOCK; then `launchctl getenv SSH_AUTH_SOCK` (apps opened
 * from Finder or the Dock don't inherit the login shell's environment, but
 * launchd usually knows the system agent's socket); then the 1Password SSH
 * agent's socket when that file exists. A path is only used when it is a
 * socket — a stale SSH_AUTH_SOCK left over from an old session falls through
 * to the next candidate.
 *
 * The lookups are injected so the order and fallbacks are tested without a
 * real agent.
 */
import { execFile } from "child_process";
import * as fsp from "fs/promises";
import { homedir } from "os";
import * as path from "path";

export const NO_AGENT_MESSAGE = "No SSH agent is running. Start one, or enable the 1Password SSH agent.";

/** Relative to the home folder. */
export const ONEPASSWORD_AGENT_SOCKET = path.join(
  "Library",
  "Group Containers",
  "2BUA8C4S2C.com.1password",
  "t",
  "agent.sock",
);

export type AgentSocketSource = "environment" | "launchd" | "1password";

export interface AgentSocketDeps {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** `launchctl getenv <name>`: the value, or null when unset or launchctl fails. */
  launchctlGetenv: (name: string) => Promise<string | null>;
  /** True when `p` exists and is a Unix socket. */
  isSocket: (p: string) => Promise<boolean>;
}

function launchctlGetenv(name: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/bin/launchctl", ["getenv", name], { timeout: 2000 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim() || null);
    });
  });
}

async function isSocket(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isSocket();
  } catch {
    return false;
  }
}

export const defaultAgentSocketDeps: AgentSocketDeps = {
  env: process.env,
  homeDir: homedir(),
  launchctlGetenv,
  isSocket,
};

/** The first usable agent socket and where it came from, or null when there is none. */
export async function locateAgentSocket(
  deps: AgentSocketDeps = defaultAgentSocketDeps,
): Promise<{ path: string; source: AgentSocketSource } | null> {
  const fromEnv = deps.env.SSH_AUTH_SOCK?.trim();
  if (fromEnv && (await deps.isSocket(fromEnv))) return { path: fromEnv, source: "environment" };

  // Only asked when the environment had no working socket (off macOS there's no launchctl, so it's null).
  const fromLaunchd = (await deps.launchctlGetenv("SSH_AUTH_SOCK"))?.trim();
  if (fromLaunchd && fromLaunchd !== fromEnv && (await deps.isSocket(fromLaunchd))) {
    return { path: fromLaunchd, source: "launchd" };
  }

  const onePassword = path.join(deps.homeDir, ONEPASSWORD_AGENT_SOCKET);
  if (await deps.isSocket(onePassword)) return { path: onePassword, source: "1password" };
  return null;
}

/** The agent socket to sign in with; throws NO_AGENT_MESSAGE when none is running. */
export async function findAgentSocket(deps: AgentSocketDeps = defaultAgentSocketDeps): Promise<string> {
  const found = await locateAgentSocket(deps);
  if (!found) throw new Error(NO_AGENT_MESSAGE);
  return found.path;
}
