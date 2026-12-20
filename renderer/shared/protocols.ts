/**
 * Everything the UI says about a protocol, in one place: its label, what it
 * gives you, default port, icon and colour. ProtocolBadge (lib/ui) draws it;
 * the connection form, connection list, Sessions sidebar and command palette
 * all read from here instead of keeping their own copies.
 *
 * Pure data and rules (no React, no DOM), so it is unit tested and safe to
 * import from main if that ever needs it.
 */
import type { AuthType, ConnectionProfileDTO, Protocol } from "./ipc-contract";

/** Names of the icons ProtocolBadge maps to Lucide components (lib/ui/protocol-badge.tsx). */
export type ProtocolIconKey =
  | "terminal"
  | "folder-sync"
  | "radio-tower"
  | "monitor"
  | "screen-share"
  | "server"
  | "shield-check"
  | "network"
  | "usb";

/** Badge colour names; each maps to a --support-* theme token (styles.css). */
export type ProtocolColor =
  "blue" | "green" | "purple" | "orange" | "magenta" | "red" | "yellow" | "teal" | "secondary";

export interface ProtocolInfo {
  value: Protocol;
  /** "SSH", "Mosh". */
  label: string;
  /** What the protocol gives you, for the protocol picker. */
  hint: string;
  /** A serial profile's "port" is its speed in baud. */
  defaultPort: number;
  icon: ProtocolIconKey;
  color: ProtocolColor;
}

/** Picker order: the common terminal and file protocols first. */
export const PROTOCOLS: readonly ProtocolInfo[] = [
  { value: "ssh", label: "SSH", hint: "Terminal, plus files", defaultPort: 22, icon: "terminal", color: "orange" },
  { value: "sftp", label: "SFTP", hint: "Files, plus terminal", defaultPort: 22, icon: "folder-sync", color: "blue" },
  { value: "mosh", label: "Mosh", hint: "Roaming terminal", defaultPort: 22, icon: "radio-tower", color: "yellow" },
  { value: "rdp", label: "RDP", hint: "Windows desktop", defaultPort: 3389, icon: "monitor", color: "magenta" },
  { value: "vnc", label: "VNC", hint: "Screen sharing", defaultPort: 5900, icon: "screen-share", color: "red" },
  { value: "ftp", label: "FTP", hint: "Files, unencrypted", defaultPort: 21, icon: "server", color: "green" },
  { value: "ftps", label: "FTPS", hint: "Files over TLS", defaultPort: 990, icon: "shield-check", color: "purple" },
  {
    value: "telnet",
    label: "Telnet",
    hint: "Terminal, unencrypted",
    defaultPort: 23,
    icon: "network",
    color: "secondary",
  },
  { value: "serial", label: "Serial", hint: "Console cable", defaultPort: 115200, icon: "usb", color: "teal" },
];

const BY_VALUE = new Map(PROTOCOLS.map((p) => [p.value, p]));

/** Info for a protocol. Unknown values (old data, a newer app's export) get a neutral fallback. */
export function protocolInfo(protocol: Protocol | string): ProtocolInfo {
  return (
    BY_VALUE.get(protocol as Protocol) ?? {
      value: protocol as Protocol,
      label: String(protocol).toUpperCase(),
      hint: "",
      defaultPort: 22,
      icon: "server",
      color: "secondary",
    }
  );
}

export function protocolLabel(protocol: Protocol | string): string {
  return protocolInfo(protocol).label;
}

export function defaultPort(protocol: Protocol): number {
  return protocolInfo(protocol).defaultPort;
}

/** Order used to group connections by protocol (the connection list's Show menu). */
export const PROTOCOL_ORDER: readonly Protocol[] = [
  "sftp",
  "ssh",
  "mosh",
  "telnet",
  "serial",
  "ftp",
  "ftps",
  "rdp",
  "vnc",
];

/** Protocols that sign in over SSH, so they support keys, the SSH agent, jump hosts and the SSH options. */
export const SSH_BASED: readonly Protocol[] = ["ssh", "sftp", "mosh"];
/** Protocols that can tunnel through an SSH jump host. */
export const JUMP_CAPABLE: readonly Protocol[] = [...SSH_BASED, "vnc"];
/** Protocols with a remote filesystem, where a starting folder makes sense. */
export const HAS_FILES: readonly Protocol[] = ["ssh", "sftp", "ftp", "ftps"];
/** Quick Connect's choices: protocols that need nothing beyond host, port, user and password. */
export const QUICK_CONNECT_PROTOCOLS: readonly Protocol[] = ["sftp", "ssh", "mosh", "ftp", "ftps", "telnet"];

export function isSshBased(protocol: Protocol): boolean {
  return SSH_BASED.includes(protocol);
}

/**
 * Protocols that never take a password up front: VNC asks in its own viewer
 * (and only if the server wants one); Telnet and serial sign in inside the
 * terminal.
 */
const SIGNS_IN_ELSEWHERE: readonly Protocol[] = ["vnc", "telnet", "serial"];

/** The sign-in method a profile really uses: only SSH-based protocols can use a key or the agent. */
export function effectiveAuthType(protocol: Protocol, authType: AuthType): AuthType {
  return isSshBased(protocol) ? authType : "password";
}

/**
 * Whether connecting to this profile should ask for a password first: a
 * password profile with none saved, on a protocol that signs in up front.
 * Key and agent profiles never do (a passphrase or MFA code, if needed, comes
 * from main's auth:prompt instead).
 */
export function needsPasswordPrompt(
  profile: Pick<ConnectionProfileDTO, "protocol" | "authType" | "hasSecret">,
): boolean {
  if (profile.hasSecret) return false;
  if (SIGNS_IN_ELSEWHERE.includes(profile.protocol)) return false;
  return effectiveAuthType(profile.protocol, profile.authType) === "password";
}
