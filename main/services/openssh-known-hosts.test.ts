import { createHash, createHmac } from "crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { describe, it, expect } from "vitest";

import {
  formatStoredFingerprint,
  keyTypeOf,
  knownHostsName,
  lookupKnownHost,
  openSshFingerprint,
  parseKnownHosts,
  readOpenSshKnownHosts,
} from "./openssh-known-hosts.js";

/** An SSH wire-format public key blob: string type, then some key bytes. */
function blob(type: string, fill: number): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(typeBuf.length);
  return Buffer.concat([len, typeBuf, Buffer.alloc(32, fill)]);
}

function hashedName(name: string, salt = Buffer.alloc(20, 7)): string {
  const hash = createHmac("sha1", salt).update(name).digest("base64");
  return `|1|${salt.toString("base64")}|${hash}`;
}

const ED_A = blob("ssh-ed25519", 1);
const ED_B = blob("ssh-ed25519", 2);
const RSA = blob("ssh-rsa", 3);
const line = (hosts: string, key: Buffer, type = keyTypeOf(key)) => `${hosts} ${type} ${key.toString("base64")}`;

describe("openSshFingerprint", () => {
  it("matches ssh-keygen's SHA256:unpadded-base64 format", () => {
    const expected = createHash("sha256").update(ED_A).digest("base64").replace(/=+$/, "");
    expect(openSshFingerprint(ED_A)).toBe(`SHA256:${expected}`);
    expect(openSshFingerprint(ED_A)).not.toContain("=");
  });

  it("formats a stored padded fingerprint the same way", () => {
    const padded = createHash("sha256").update(ED_A).digest("base64");
    expect(formatStoredFingerprint(padded)).toBe(openSshFingerprint(ED_A));
  });
});

describe("keyTypeOf", () => {
  it("reads the type string from the blob", () => {
    expect(keyTypeOf(ED_A)).toBe("ssh-ed25519");
    expect(keyTypeOf(RSA)).toBe("ssh-rsa");
  });

  it("returns null for garbage", () => {
    expect(keyTypeOf(Buffer.from([0, 0]))).toBeNull();
    expect(keyTypeOf(Buffer.from([0xff, 0xff, 0xff, 0xff, 1]))).toBeNull();
  });
});

describe("knownHostsName", () => {
  it("is bare for port 22 and bracketed otherwise, lower-cased", () => {
    expect(knownHostsName("Example.COM", 22)).toBe("example.com");
    expect(knownHostsName("example.com", 2222)).toBe("[example.com]:2222");
  });
});

describe("parseKnownHosts", () => {
  it("skips comments, blank lines, cert-authority lines and malformed lines", () => {
    const text = [
      "# comment",
      "",
      line("a.example", ED_A),
      "@cert-authority *.example ssh-ed25519 AAAA",
      "broken-line-without-key",
      "b.example ssh-ed25519 not*base64",
      `@revoked ${line("c.example", ED_B)}`,
    ].join("\n");
    const entries = parseKnownHosts(text);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ marker: null, patterns: ["a.example"], keyType: "ssh-ed25519" });
    expect(entries[0].key.equals(ED_A)).toBe(true);
    expect(entries[1].marker).toBe("revoked");
  });
});

describe("lookupKnownHost", () => {
  it("matches a plain entry, including one of several comma-separated names", () => {
    const entries = parseKnownHosts(line("other,host.example,10.0.0.1", ED_A));
    expect(lookupKnownHost(entries, "host.example", 22, ED_A)).toEqual({ status: "match" });
    expect(lookupKnownHost(entries, "10.0.0.1", 22, ED_A)).toEqual({ status: "match" });
  });

  it("uses the [host]:port form for non-standard ports", () => {
    const entries = parseKnownHosts(line("[host.example]:2222", ED_A));
    expect(lookupKnownHost(entries, "host.example", 2222, ED_A)).toEqual({ status: "match" });
    expect(lookupKnownHost(entries, "host.example", 22, ED_A)).toEqual({ status: "unknown" });
  });

  it("matches hashed entries for both port forms", () => {
    const entries = parseKnownHosts(
      [line(hashedName("host.example"), ED_A), line(hashedName("[host.example]:2222"), RSA)].join("\n"),
    );
    expect(lookupKnownHost(entries, "host.example", 22, ED_A)).toEqual({ status: "match" });
    expect(lookupKnownHost(entries, "host.example", 2222, RSA)).toEqual({ status: "match" });
    expect(lookupKnownHost(entries, "else.example", 22, ED_A)).toEqual({ status: "unknown" });
  });

  it("reports a different key of the same type as changed, with the recorded fingerprint", () => {
    const entries = parseKnownHosts(line(hashedName("host.example"), ED_A));
    expect(lookupKnownHost(entries, "host.example", 22, ED_B)).toEqual({
      status: "changed",
      knownFingerprint: openSshFingerprint(ED_A),
      keyType: "ssh-ed25519",
    });
  });

  it("treats a host known only by another key type as unknown", () => {
    const entries = parseKnownHosts(line("host.example", RSA));
    expect(lookupKnownHost(entries, "host.example", 22, ED_A)).toEqual({ status: "unknown" });
  });

  it("supports wildcards and negation", () => {
    const entries = parseKnownHosts(line("*.example,!bad.example", ED_A));
    expect(lookupKnownHost(entries, "web.example", 22, ED_A)).toEqual({ status: "match" });
    expect(lookupKnownHost(entries, "bad.example", 22, ED_A)).toEqual({ status: "unknown" });
  });

  it("treats a revoked key as changed even if it's also listed as trusted", () => {
    const entries = parseKnownHosts([line("host.example", ED_A), `@revoked ${line("host.example", ED_A)}`].join("\n"));
    expect(lookupKnownHost(entries, "host.example", 22, ED_A).status).toBe("changed");
  });
});

describe("readOpenSshKnownHosts", () => {
  it("reads a file and returns no entries when it's missing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-kh-"));
    try {
      const file = path.join(dir, "known_hosts");
      await fs.writeFile(file, line("host.example", ED_A));
      expect(await readOpenSshKnownHosts(file)).toHaveLength(1);
      expect(await readOpenSshKnownHosts(path.join(dir, "missing"))).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
