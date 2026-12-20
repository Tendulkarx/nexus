/**
 * The one place an untrusted connection profile (from IPC, an inline quick
 * connect, or an import file) is turned into a typed ConnectionInput. Used by
 * handlers/connections.ts, handlers/sessions.ts and connection-transfer.ts,
 * so every path into a session or the store gets the same checks.
 */
import { asRecord, optString, reqString } from "../handlers/validate.js";

import type { AuthType, ConnectionInput, JumpHostInput, Protocol } from "@shared/ipc-contract";

// Keyed by Protocol so adding one to the union fails type-checking here until it's accepted too.
const PROTOCOL_SET: Record<Protocol, true> = {
  sftp: true,
  ftp: true,
  ftps: true,
  ssh: true,
  rdp: true,
  vnc: true,
  mosh: true,
  telnet: true,
  serial: true,
};
export const PROTOCOLS = Object.keys(PROTOCOL_SET) as Protocol[];
const SSH_BASED: Protocol[] = ["ssh", "sftp", "mosh"];
// Keyed by AuthType for the same reason. "agent" needs no secret and no key file.
const AUTH_TYPE_SET: Record<AuthType, true> = { password: true, key: true, agent: true };
const AUTH_TYPES = Object.keys(AUTH_TYPE_SET) as AuthType[];

export function isAuthType(value: unknown): value is AuthType {
  return typeof value === "string" && (AUTH_TYPES as string[]).includes(value);
}
/** Serial profiles keep the baud rate in `port`, which goes well past 65535. */
const MAX_BAUD = 10_000_000;

/**
 * A host name, address or (serial) device path. Rejects leading "-" (it would
 * be read as an option by mosh-client, ssh and friends) and whitespace or
 * control characters.
 */
export function isValidHost(host: string): boolean {
  if (host.length > 1024 || host.startsWith("-") || /\s/.test(host)) return false;
  return ![...host].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
}

function coerceHost(obj: Record<string, unknown>, context: string): string {
  const host = reqString(obj, "host", context).trim();
  if (!host || !isValidHost(host)) throw new Error(`${context}: invalid host "${host}"`);
  return host;
}

/** 0 means "the protocol's default port"; a missing or non-numeric value is 0, as it always was. */
function coercePort(value: unknown, protocol: Protocol | null, context: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  if (!Number.isInteger(value) || value < 0) throw new Error(`${context}: invalid port ${value}`);
  const max = protocol === "serial" ? MAX_BAUD : 65_535;
  if (value > max) throw new Error(`${context}: invalid port ${value}`);
  return value;
}

function coerceAuthType(obj: Record<string, unknown>, context: string): AuthType {
  const authType = reqString(obj, "authType", context) as AuthType;
  if (!AUTH_TYPES.includes(authType)) throw new Error(`${context}: invalid authType "${authType}"`);
  return authType;
}

export function coerceJumpHost(value: unknown, context: string): JumpHostInput {
  const obj = asRecord(value, context);
  return {
    host: coerceHost(obj, context),
    port: coercePort(obj.port, null, context),
    username: reqString(obj, "username", context),
    authType: coerceAuthType(obj, context),
    privateKeyPath: optString(obj, "privateKeyPath") ?? null,
    secret: optString(obj, "secret") ?? undefined,
  };
}

export interface CoerceOptions {
  /** Inline quick-connect profiles may leave the name blank; it's derived from user@host. Default true. */
  requireName?: boolean;
}

export function coerceConnectionInput(value: unknown, context: string, options: CoerceOptions = {}): ConnectionInput {
  const obj = asRecord(value, context);
  const protocol = reqString(obj, "protocol", context) as Protocol;
  if (!PROTOCOLS.includes(protocol)) throw new Error(`${context}: invalid protocol "${protocol}"`);
  const tags = Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === "string") : [];

  return {
    name: options.requireName === false ? (optString(obj, "name") ?? "") : reqString(obj, "name", context),
    protocol,
    host: coerceHost(obj, context),
    port: coercePort(obj.port, protocol, context),
    // SSH needs a user; RDP, VNC and FTP servers may not (the form allows it blank for them).
    username: SSH_BASED.includes(protocol) ? reqString(obj, "username", context) : (optString(obj, "username") ?? ""),
    authType: coerceAuthType(obj, context),
    privateKeyPath: optString(obj, "privateKeyPath") ?? null,
    folderId: optString(obj, "folderId") ?? null,
    tags,
    defaultRemotePath: optString(obj, "defaultRemotePath") ?? null,
    color: optString(obj, "color") ?? null,
    secret: optString(obj, "secret") ?? undefined,
    jumpHost: obj.jumpHost ? coerceJumpHost(obj.jumpHost, `${context}.jumpHost`) : null,
    agentForward: obj.agentForward === true,
    x11Forward: obj.x11Forward === true,
    onConnectCommand: optString(obj, "onConnectCommand") ?? null,
  };
}

export function coerceConnectionPatch(value: unknown, context: string): Partial<ConnectionInput> {
  const obj = asRecord(value, context);
  const patch: Partial<ConnectionInput> = {};
  if (typeof obj.name === "string") patch.name = obj.name;
  if (typeof obj.protocol === "string" && PROTOCOLS.includes(obj.protocol as Protocol))
    patch.protocol = obj.protocol as Protocol;
  if (typeof obj.host === "string") patch.host = coerceHost(obj, context);
  if (typeof obj.port === "number") patch.port = coercePort(obj.port, patch.protocol ?? "serial", context);
  if (typeof obj.username === "string") patch.username = obj.username;
  if (typeof obj.authType === "string" && AUTH_TYPES.includes(obj.authType as AuthType))
    patch.authType = obj.authType as AuthType;
  if ("privateKeyPath" in obj) patch.privateKeyPath = optString(obj, "privateKeyPath") ?? null;
  if ("folderId" in obj) patch.folderId = optString(obj, "folderId") ?? null;
  if (Array.isArray(obj.tags)) patch.tags = obj.tags.filter((t): t is string => typeof t === "string");
  if ("defaultRemotePath" in obj) patch.defaultRemotePath = optString(obj, "defaultRemotePath") ?? null;
  if ("color" in obj) patch.color = optString(obj, "color") ?? null;
  if (typeof obj.secret === "string") patch.secret = obj.secret;
  if ("jumpHost" in obj) {
    patch.jumpHost = obj.jumpHost === null ? null : coerceJumpHost(obj.jumpHost, `${context}.jumpHost`);
  }
  if (typeof obj.agentForward === "boolean") patch.agentForward = obj.agentForward;
  if (typeof obj.x11Forward === "boolean") patch.x11Forward = obj.x11Forward;
  if ("onConnectCommand" in obj) patch.onConnectCommand = optString(obj, "onConnectCommand") ?? null;
  return patch;
}
