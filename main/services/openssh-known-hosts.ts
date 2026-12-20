/**
 * Reads OpenSSH's ~/.ssh/known_hosts so a host the user already trusts from
 * the command line connects without a prompt, and a host whose key differs
 * from what OpenSSH recorded is flagged as changed. Parsing and matching are
 * pure (no I/O) and tested; only readOpenSshKnownHosts() touches the disk.
 *
 * Supported: plain and comma-separated host patterns, `[host]:port` for
 * non-22 ports, hashed `|1|salt|hash` entries, `*`/`?` wildcards, `!negated`
 * patterns, and the `@revoked` marker. `@cert-authority` lines are skipped
 * (Nexus doesn't do host certificates).
 */
import { createHash, createHmac } from "crypto";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";

export interface KnownHostEntry {
  marker: "revoked" | null;
  /** Comma-separated patterns as written, or one hashed `|1|salt|hash` token. */
  patterns: string[];
  keyType: string;
  /** Raw public key blob (the base64 field, decoded). */
  key: Buffer;
}

export type KnownHostLookup =
  | { status: "match" }
  | { status: "unknown" }
  /** A key of the same type is recorded for this host, but it's a different key (or this key is @revoked). */
  | { status: "changed"; knownFingerprint: string; keyType: string };

/** OpenSSH's fingerprint format: "SHA256:" + unpadded base64 of the key blob's SHA-256. */
export function openSshFingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** Same, from a fingerprint already stored as padded base64 (known-hosts-store.ts's format). */
export function formatStoredFingerprint(base64: string): string {
  return `SHA256:${base64.replace(/=+$/, "")}`;
}

/** The key type ("ssh-ed25519", "ecdsa-sha2-nistp256", …) encoded at the start of an SSH public key blob. */
export function keyTypeOf(key: Buffer): string | null {
  if (key.length < 4) return null;
  const len = key.readUInt32BE(0);
  if (len === 0 || len > 64 || key.length < 4 + len) return null;
  const type = key.subarray(4, 4 + len).toString("ascii");
  return /^[\x21-\x7e]+$/.test(type) ? type : null;
}

export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    let marker: KnownHostEntry["marker"] = null;
    if (fields[0].startsWith("@")) {
      const m = fields.shift();
      if (m === "@revoked") marker = "revoked";
      else continue; // @cert-authority or unknown marker
    }
    if (fields.length < 3) continue;
    const [hosts, keyType, keyBase64] = fields;
    if (!/^[A-Za-z0-9+/]+=*$/.test(keyBase64)) continue;
    const key = Buffer.from(keyBase64, "base64");
    if (key.length === 0) continue;
    entries.push({ marker, patterns: hosts.split(",").filter(Boolean), keyType, key });
  }
  return entries;
}

/** How OpenSSH writes a host in known_hosts: bare for port 22, `[host]:port` otherwise. */
export function knownHostsName(host: string, port: number): string {
  const h = host.toLowerCase();
  return port === 22 || port === 0 ? h : `[${h}]:${port}`;
}

function matchesHashed(token: string, name: string): boolean {
  const parts = token.split("|"); // ["", "1", salt, hash]
  if (parts.length !== 4 || parts[1] !== "1") return false;
  const salt = Buffer.from(parts[2], "base64");
  const expected = Buffer.from(parts[3], "base64");
  const actual = createHmac("sha1", salt).update(name).digest();
  return expected.length === actual.length && expected.equals(actual);
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/** True when the entry's host patterns cover `name` (a knownHostsName()). */
function entryMatchesHost(entry: KnownHostEntry, name: string): boolean {
  let matched = false;
  for (const pattern of entry.patterns) {
    if (pattern.startsWith("|")) {
      if (matchesHashed(pattern, name)) matched = true;
      continue;
    }
    const negated = pattern.startsWith("!");
    const body = negated ? pattern.slice(1) : pattern;
    if (wildcardToRegExp(body).test(name)) {
      if (negated) return false; // a negated match overrides every positive one on the line
      matched = true;
    }
  }
  return matched;
}

/**
 * Checks a server's key against known_hosts entries. "changed" only when a
 * key of the same type is recorded and differs — like OpenSSH, a host known
 * only by other key types is treated as not yet known.
 */
export function lookupKnownHost(entries: KnownHostEntry[], host: string, port: number, key: Buffer): KnownHostLookup {
  const name = knownHostsName(host, port);
  const keyType = keyTypeOf(key);
  const forHost = entries.filter((e) => entryMatchesHost(e, name));

  const revoked = forHost.find((e) => e.marker === "revoked" && e.key.equals(key));
  if (revoked)
    return { status: "changed", knownFingerprint: openSshFingerprint(revoked.key), keyType: revoked.keyType };

  const plain = forHost.filter((e) => e.marker === null);
  if (plain.some((e) => e.key.equals(key))) return { status: "match" };
  const sameType = plain.find((e) => e.keyType === keyType);
  if (sameType)
    return { status: "changed", knownFingerprint: openSshFingerprint(sameType.key), keyType: sameType.keyType };
  return { status: "unknown" };
}

export function defaultKnownHostsPath(): string {
  return path.join(os.homedir(), ".ssh", "known_hosts");
}

/** Parsed ~/.ssh/known_hosts, or no entries when it's missing or unreadable. */
export async function readOpenSshKnownHosts(file = defaultKnownHostsPath()): Promise<KnownHostEntry[]> {
  try {
    return parseKnownHosts(await fsp.readFile(file, "utf-8"));
  } catch {
    return [];
  }
}
