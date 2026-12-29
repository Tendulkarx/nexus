import type { AuthType, ConnectionProfileDTO } from "@shared/ipc-contract";

/** How a profile signs in, in a word or two, for cards and rows. */
export const AUTH_LABEL: Record<AuthType, string> = {
  password: "Password",
  key: "Key",
  agent: "SSH agent",
};

export function connectionAddress(profile: Pick<ConnectionProfileDTO, "protocol" | "host" | "port" | "username">) {
  if (profile.protocol === "serial") return `${profile.host} · ${profile.port} baud`;
  const host = profile.host.includes(":") && !profile.host.startsWith("[") ? `[${profile.host}]` : profile.host;
  return `${profile.username ? `${profile.username}@` : ""}${host}:${profile.port}`;
}
