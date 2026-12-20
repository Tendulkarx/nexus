/**
 * Password-based encryption for connection-profile export files.
 *
 * CredentialVault's safeStorage ciphertext is bound to this machine's/user's
 * OS keychain — it cannot be decrypted on another machine (or even another
 * user account), so it's useless for a portable export file. Instead, when a
 * user opts in to including secrets in an export, each one is decrypted from
 * the vault, then re-encrypted here with a key derived from a user-supplied
 * export password (scrypt) using AES-256-GCM. The same password is required
 * to import those secrets back.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

export interface KdfParams {
  salt: string;
  n: number;
  r: number;
  p: number;
}

export interface EncryptedPayload {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export function generateKdfParams(): KdfParams {
  return { salt: randomBytes(SALT_LENGTH).toString("base64"), n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P };
}

/** KDF params can come from a file someone else wrote: keep them in a range that can't exhaust memory or CPU. */
function checkKdfParams(params: KdfParams): void {
  const powerOfTwo = (n: number) => Number.isInteger(n) && n > 1 && (n & (n - 1)) === 0;
  if (
    typeof params?.salt !== "string" ||
    !powerOfTwo(params.n) ||
    params.n > 2 ** 20 ||
    !Number.isInteger(params.r) ||
    params.r < 1 ||
    params.r > 32 ||
    !Number.isInteger(params.p) ||
    params.p < 1 ||
    params.p > 16
  ) {
    throw new Error("Unsupported key-derivation settings in this file");
  }
}

/** Derived keys by passphrase hash + params, so a sync cycle doesn't re-run scrypt every time. Small and per-process. */
const keyCache = new Map<string, Promise<Buffer>>();
const KEY_CACHE_LIMIT = 8;

/**
 * scrypt(password, salt) off the main thread (crypto.scrypt runs in libuv's
 * pool), cached per passphrase + salt/params. The cache key holds a SHA-256 of
 * the passphrase, never the passphrase itself.
 */
export function deriveExportKey(password: string, params: KdfParams): Promise<Buffer> {
  checkKdfParams(params);
  const cacheKey = [
    createHash("sha256").update(password, "utf-8").digest("base64"),
    params.salt,
    params.n,
    params.r,
    params.p,
  ].join(":");
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const derived = new Promise<Buffer>((resolve, reject) => {
    // 128 * N * r bytes of scratch memory, plus headroom.
    const maxmem = 128 * params.n * params.r * 2 + 1024 * 1024;
    scrypt(password, Buffer.from(params.salt, "base64"), KEY_LENGTH, { N: params.n, r: params.r, p: params.p, maxmem }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
  keyCache.set(cacheKey, derived);
  derived.catch(() => keyCache.delete(cacheKey));
  while (keyCache.size > KEY_CACHE_LIMIT) keyCache.delete(keyCache.keys().next().value!);
  return derived;
}

/** Forgets every cached key (tests; or after the passphrase changes). */
export function clearDerivedKeyCache(): void {
  keyCache.clear();
}

export function encryptSecret(plaintext: string, key: Buffer): EncryptedPayload {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

/** Throws if `key` doesn't match the key the payload was encrypted with (wrong password). */
export function decryptSecret(payload: EncryptedPayload, key: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf-8");
}
