/**
 * ed25519 host keys that ssh2 can actually load.
 *
 * ssh2's utils.generateKeyPairSync("ed25519") returns a key its own parser rejects
 * ("Malformed OpenSSH private key") roughly once in 300 calls. A server given such a key throws
 * at construction, so the local SFTP server could fail to start, and since its key is generated
 * once and kept, it would keep failing. Generate until the key parses.
 */
import ssh2 from "ssh2";

const { utils } = ssh2;
const MAX_ATTEMPTS = 20;

/** True when ssh2 can load `key` as a private key. */
export function isUsableHostKey(key: string | Buffer): boolean {
  const parsed = utils.parseKey(key);
  return !(parsed instanceof Error) && !(Array.isArray(parsed) && parsed.length === 0);
}

/** A fresh OpenSSH-format ed25519 private key that ssh2 is known to accept. */
export function generateHostKey(
  generate: () => string = () => utils.generateKeyPairSync("ed25519").private,
  usable: (key: string) => boolean = isUsableHostKey,
): string {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const key = generate();
    if (usable(key)) return key;
  }
  throw new Error("Couldn't generate a usable SSH host key");
}
