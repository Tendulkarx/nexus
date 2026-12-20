import type { AuthType } from "@shared/ipc-contract";

/** How a profile signs in, in a word or two, for cards and rows. */
export const AUTH_LABEL: Record<AuthType, string> = {
  password: "Password",
  key: "Key",
  agent: "SSH agent",
};
