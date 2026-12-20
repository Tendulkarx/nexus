import { describe, it, expect } from "vitest";

import {
  clearDerivedKeyCache,
  generateKdfParams,
  deriveExportKey,
  encryptSecret,
  decryptSecret,
} from "./connection-export-crypto.js";

describe("connection export crypto", () => {
  it("round-trips a secret through encrypt/decrypt with the correct password", async () => {
    const kdf = generateKdfParams();
    const key = await deriveExportKey("correct horse battery staple", kdf);

    const payload = encryptSecret("hunter2", key);
    expect(payload.ciphertext).not.toContain("hunter2");

    expect(decryptSecret(payload, key)).toBe("hunter2");
  });

  it("fails to decrypt with the wrong password", async () => {
    const kdf = generateKdfParams();
    const rightKey = await deriveExportKey("correct horse battery staple", kdf);
    const wrongKey = await deriveExportKey("incorrect horse", kdf);

    const payload = encryptSecret("hunter2", rightKey);

    expect(() => decryptSecret(payload, wrongKey)).toThrow();
  });

  it("derives different keys for different salts even with the same password", async () => {
    const kdfA = generateKdfParams();
    const kdfB = generateKdfParams();
    expect(kdfA.salt).not.toBe(kdfB.salt);

    const keyA = await deriveExportKey("same password", kdfA);
    const keyB = await deriveExportKey("same password", kdfB);
    expect(keyA.equals(keyB)).toBe(false);
  });

  it("produces different ciphertext for the same plaintext on repeated calls (random IV)", async () => {
    const kdf = generateKdfParams();
    const key = await deriveExportKey("password", kdf);

    const first = encryptSecret("hunter2", key);
    const second = encryptSecret("hunter2", key);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it("rejects a tampered ciphertext (auth tag mismatch)", async () => {
    const kdf = generateKdfParams();
    const key = await deriveExportKey("password", kdf);
    const payload = encryptSecret("hunter2", key);

    const tampered = { ...payload, ciphertext: Buffer.from("tampered-data").toString("base64") };
    expect(() => decryptSecret(tampered, key)).toThrow();
  });

  it("caches the derived key for the same passphrase and salt", async () => {
    clearDerivedKeyCache();
    const kdf = generateKdfParams();
    const first = deriveExportKey("password", kdf);
    const second = deriveExportKey("password", kdf);
    expect(second).toBe(first);
    expect((await first).length).toBe(32);
  });

  it("refuses key-derivation settings that could exhaust memory", async () => {
    const kdf = { ...generateKdfParams(), n: 2 ** 24 };
    expect(() => deriveExportKey("password", kdf)).toThrow(/Unsupported/);
    expect(() => deriveExportKey("password", { ...generateKdfParams(), n: 1000 })).toThrow(/Unsupported/);
  });
});
