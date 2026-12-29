import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let home: string;
let data: string;
const faults = vi.hoisted(() => ({ publicPath: "", mode: "", storeWrite: false }));
vi.mock("electron", () => ({ app: { getPath: () => data, on: vi.fn() } }));
vi.mock("os", async (original) => ({ ...(await original<typeof import("os")>()), homedir: () => home }));
vi.mock("fs/promises", async (original) => {
  const actual = await original<typeof import("fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (String(args[0]) === faults.publicPath && args[1] === "wx") {
        if (faults.mode === "collision") await actual.writeFile(args[0], "existing public file", { flag: "wx" });
        const handle = await actual.open(...args);
        if (faults.mode === "public-write" || faults.mode === "fingerprint") {
          return new Proxy(handle, {
            get(target, property) {
              if (property === "writeFile") {
                return async () => {
                  await target.writeFile("invalid public key");
                  if (faults.mode === "public-write") throw new Error("public write failed");
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return handle;
      }
      return actual.open(...args);
    },
  };
});
vi.mock("./atomic-write.js", async (original) => {
  const actual = await original<typeof import("./atomic-write.js")>();
  return {
    ...actual,
    writeFileAtomic: async (...args: Parameters<typeof actual.writeFileAtomic>) => {
      if (faults.storeWrite && args[0].endsWith("ssh-keys.json")) {
        faults.storeWrite = false;
        throw new Error("metadata write failed");
      }
      return actual.writeFileAtomic(...args);
    },
  };
});
vi.mock("./credential-vault.js", () => ({
  credentialVault: {
    encrypt: async (value: string) => `encrypted:${Buffer.from(value).toString("base64")}`,
    decrypt: async (value: string) => Buffer.from(value.slice("encrypted:".length), "base64").toString(),
  },
}));

type Manager = typeof import("./ssh-key-manager.js");
let manager: Manager;
beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-key-manager-"));
  data = path.join(home, "data");
  manager = await import("./ssh-key-manager.js");
});
afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe("managed SSH keys", () => {
  it("generates encrypted keys, imports them, and keeps passphrases out of returned metadata", async () => {
    const key = await manager.generateSshKey({ name: "test", type: "ed25519", passphrase: "test-passphrase" });
    expect(key.hasPassphrase).toBe(true);
    expect(key).not.toHaveProperty("passphraseCiphertext");
    expect((await fs.stat(key.privateKeyPath)).mode & 0o777).toBe(0o600);
    expect(
      execFileSync("ssh-keygen", ["-y", "-P", "test-passphrase", "-f", key.privateKeyPath], { encoding: "utf8" }),
    ).toMatch(/^ssh-ed25519 /);
    const imported = await manager.importSshKey({
      sourcePath: key.privateKeyPath,
      name: "imported",
      passphrase: "test-passphrase",
    });
    expect(await fs.readFile(imported.publicKeyPath, "utf8")).toMatch(/^ssh-ed25519 /);
    expect(await manager.managedKeyPassphrase(imported.privateKeyPath)).toBe("test-passphrase");
    expect(await fs.readFile(path.join(data, "ssh-keys.json"), "utf8")).not.toContain("test-passphrase");
    await expect(
      manager.importSshKey({
        sourcePath: key.privateKeyPath,
        name: "wrong-password",
        passphrase: "incorrect",
      }),
    ).rejects.toThrow();
    await expect(fs.stat(path.join(home, ".ssh", "nexus", "wrong-password"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("generates RSA keys and serializes simultaneous requests for the same name", async () => {
    const keys = await Promise.all([
      manager.generateSshKey({ name: "same", type: "rsa", bits: 3072 }),
      manager.generateSshKey({ name: "same", type: "ed25519" }),
    ]);
    expect(keys[0].privateKeyPath).not.toBe(keys[1].privateKeyPath);
    expect(await fs.readFile(keys[0].publicKeyPath, "utf8")).toMatch(/^ssh-rsa /);
    expect((await manager.listSshKeys()).map((key) => key.id)).toEqual(
      expect.arrayContaining(keys.map((key) => key.id)),
    );
  }, 30_000);

  it("rejects terminal control characters in passphrases", async () => {
    await expect(manager.generateSshKey({ name: "bad", type: "ed25519", passphrase: "one\ntwo" })).rejects.toThrow(
      /control characters/,
    );
  });

  it("cleans up files after partial public writes, fingerprint errors, and metadata write failures", async () => {
    const sourcePath = path.join(home, "source-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", sourcePath, "-N", ""]);
    for (const mode of ["public-write", "fingerprint", "metadata"] as const) {
      const name = `failure-${mode}`;
      const privatePath = path.join(home, ".ssh", "nexus", name);
      faults.publicPath = `${privatePath}.pub`;
      faults.mode = mode;
      faults.storeWrite = mode === "metadata";
      const before = await manager.listSshKeys();
      await expect(manager.importSshKey({ sourcePath, name })).rejects.toThrow();
      await expect(fs.stat(privatePath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(`${privatePath}.pub`)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await manager.listSshKeys()).toEqual(before);
      expect(
        JSON.parse(await fs.readFile(path.join(data, "ssh-keys.json"), "utf8")).keys.map(
          (key: { id: string }) => key.id,
        ),
      ).toEqual(before.map((key) => key.id));
      expect(await fs.stat(sourcePath)).toBeDefined();
    }
    faults.mode = "";
    faults.publicPath = "";
  }, 30_000);

  it("does not delete a public file created by another process during import", async () => {
    const sourcePath = path.join(home, "source-key");
    const privatePath = path.join(home, ".ssh", "nexus", "collision");
    faults.publicPath = `${privatePath}.pub`;
    faults.mode = "collision";
    await expect(manager.importSshKey({ sourcePath, name: "collision" })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(`${privatePath}.pub`, "utf8")).toBe("existing public file");
    await expect(fs.stat(privatePath)).rejects.toMatchObject({ code: "ENOENT" });
    faults.mode = "";
    faults.publicPath = "";
  });
});
