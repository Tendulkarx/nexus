import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { randomUUID } from "crypto";

import type {
  SshKey,
  SshKeyGenerateRequest,
  SshKeyImportRequest,
  SshKeyType,
  SshKeyUpdateRequest,
} from "../../renderer/shared/ipc-contract.js";
import { credentialVault } from "./credential-vault.js";
import { DataStore } from "./data-store.js";
import { parseSshKeyFingerprint, uniqueSshKeyBase } from "./ssh-key-utils.js";

interface StoredSshKey extends Omit<SshKey, "hasPassphrase"> {
  passphraseCiphertext?: string | null;
}

interface SshKeyStore {
  keys: StoredSshKey[];
}

const store = new DataStore<SshKeyStore>("ssh-keys.json", { keys: [] });
let mutationTail: Promise<void> = Promise.resolve();

async function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = mutationTail;
  let release!: () => void;
  mutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function managedDir(): string {
  return path.join(os.homedir(), ".ssh", "nexus");
}

async function runSshKeygen(args: string[], passphrases: string[] = []): Promise<{ stdout: string; stderr: string }> {
  if (passphrases.length > 0) return runSshKeygenWithPrompts(args, passphrases);
  return await new Promise((resolve, reject) => {
    const child = spawn("ssh-keygen", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SSH_ASKPASS_REQUIRE: "never" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error("ssh-keygen failed"));
    });
    child.stdin.end();
  });
}

async function runSshKeygenWithPrompts(
  args: string[],
  passphrases: string[],
): Promise<{ stdout: string; stderr: string }> {
  const ptyModule = await import("node-pty");
  return await new Promise((resolve, reject) => {
    const child = ptyModule.spawn("ssh-keygen", args, {
      name: "xterm",
      cols: 80,
      rows: 24,
      env: { ...process.env, SSH_ASKPASS_REQUIRE: "never" } as NodeJS.ProcessEnv,
    });
    let output = "";
    let pending = "";
    let answered = 0;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout: output, stderr: "" });
      else reject(new Error("ssh-keygen failed"));
    };
    const timeout = setTimeout(() => {
      settled = true;
      child.kill();
      reject(new Error("ssh-keygen passphrase prompt timed out"));
    }, 30_000);
    child.onData((chunk) => {
      output += chunk;
      pending += chunk;
      const prompt = /Enter (?:old |new |same )?passphrase[^:]*:/i.exec(pending);
      if (prompt && answered < passphrases.length) {
        pending = pending.slice(prompt.index + prompt[0].length);
        child.write(`${passphrases[answered++]}\r`);
      }
    });
    child.onExit(({ exitCode }) => finish(exitCode));
  });
}

async function ensureManagedDir(): Promise<void> {
  await fsp.mkdir(managedDir(), { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(managedDir());
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The managed SSH key folder must be a directory");
  await fsp.chmod(managedDir(), 0o700);
}

async function getSshKeyFingerprint(publicKeyPath: string): Promise<string> {
  const result = await runSshKeygen(["-lf", publicKeyPath, "-E", "sha256"]);
  return parseSshKeyFingerprint(result.stdout);
}

async function derivePublicKey(privateKeyPath: string, passphrase: string): Promise<string> {
  const result = await runSshKeygen(["-y", "-f", privateKeyPath], passphrase ? [passphrase] : []);
  const publicKey = result.stdout.split(/\r?\n/).find((line) => /^(?:ssh-ed25519|ssh-rsa) /.test(line));
  if (!publicKey) throw new Error("The key must be an Ed25519 or RSA private key");
  return publicKey.trim();
}

function validatePassphrase(passphrase: string): void {
  if ([...passphrase].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new Error("Passphrases cannot contain control characters");
  }
}

function dto(key: StoredSshKey): SshKey {
  return {
    id: key.id,
    name: key.name,
    type: key.type,
    bits: key.bits,
    comment: key.comment,
    fingerprint: key.fingerprint,
    privateKeyPath: key.privateKeyPath,
    publicKeyPath: key.publicKeyPath,
    tags: key.tags,
    hasPassphrase: Boolean(key.passphraseCiphertext),
    createdAt: key.createdAt,
    updatedAt: key.updatedAt,
  };
}

export async function listSshKeys(): Promise<SshKey[]> {
  const state = await store.load();
  return [...state.keys].sort((a, b) => b.updatedAt - a.updatedAt).map(dto);
}

/** A profile's explicit passphrase always takes precedence over this fallback. */
export async function managedKeyPassphrase(privateKeyPath: string): Promise<string | null> {
  const state = await store.load();
  const key = state.keys.find((item) => path.resolve(item.privateKeyPath) === path.resolve(privateKeyPath));
  if (!key?.passphraseCiphertext) return null;
  const passphrase = await credentialVault.decrypt(key.passphraseCiphertext);
  if (passphrase === null) throw new Error("Could not unlock the managed SSH key passphrase");
  return passphrase;
}

async function generateSshKeyImpl(req: SshKeyGenerateRequest): Promise<SshKey> {
  await ensureManagedDir();
  const base = uniqueSshKeyBase(req.name, (candidate) => {
    const privatePath = path.join(managedDir(), candidate);
    const publicPath = `${privatePath}.pub`;
    return fs.existsSync(privatePath) || fs.existsSync(publicPath);
  });
  const privateKeyPath = path.join(managedDir(), base);
  const publicKeyPath = `${privateKeyPath}.pub`;
  const comment = req.comment?.trim() ?? "";
  const passphrase = req.passphrase ?? "";
  validatePassphrase(passphrase);
  const type: SshKeyType = req.type === "rsa" ? "rsa" : "ed25519";
  const bits = type === "rsa" ? (req.bits === 4096 ? 4096 : 3072) : null;
  const passphraseCiphertext = passphrase ? await credentialVault.encrypt(passphrase) : null;

  const args = ["-q", "-t", type, ...(bits ? ["-b", String(bits)] : []), "-f", privateKeyPath, "-C", comment];

  if (passphrase) await runSshKeygen(args, [passphrase, passphrase]);
  else await runSshKeygen([...args, "-N", ""]);

  await fsp.chmod(privateKeyPath, 0o600);
  await fsp.chmod(publicKeyPath, 0o644);
  const keyFingerprint = await getSshKeyFingerprint(publicKeyPath);

  const now = Date.now();
  const key: StoredSshKey = {
    id: randomUUID(),
    name: req.name.trim() || base,
    type,
    bits,
    comment,
    fingerprint: keyFingerprint,
    privateKeyPath,
    publicKeyPath,
    tags:
      req.tags
        ?.map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 20) ?? [],
    passphraseCiphertext,
    createdAt: now,
    updatedAt: now,
  };
  const state = await store.load();
  await store.save({ keys: [key, ...state.keys] });
  return dto(key);
}

async function importSshKeyImpl(req: SshKeyImportRequest): Promise<SshKey> {
  await ensureManagedDir();
  const sourcePath = path.resolve(req.sourcePath);
  const stat = await fsp.stat(sourcePath);
  if (!stat.isFile()) throw new Error("The selected SSH key is not a regular file");

  const passphrase = req.passphrase ?? "";
  validatePassphrase(passphrase);
  const base = uniqueSshKeyBase(req.name, (candidate) => {
    const privatePath = path.join(managedDir(), candidate);
    return fs.existsSync(privatePath) || fs.existsSync(`${privatePath}.pub`);
  });
  const privateKeyPath = path.join(managedDir(), base);
  const publicKeyPath = `${privateKeyPath}.pub`;
  const passphraseCiphertext = passphrase ? await credentialVault.encrypt(passphrase) : null;

  let dest: fsp.FileHandle | null = await fsp.open(privateKeyPath, "wx", 0o600);
  let publicCreated = false;
  try {
    await dest.writeFile(await fsp.readFile(sourcePath));
    await dest.close();
    dest = null;
    const publicKey = await derivePublicKey(privateKeyPath, passphrase);
    const publicDest = await fsp.open(publicKeyPath, "wx", 0o644);
    publicCreated = true;
    try {
      await publicDest.writeFile(`${publicKey}\n`);
    } finally {
      await publicDest.close();
    }

    const keyFingerprint = await getSshKeyFingerprint(publicKeyPath);
    const type: SshKeyType = publicKey.startsWith("ssh-rsa ") ? "rsa" : "ed25519";
    const comment = publicKey.split(/\s+/).slice(2).join(" ");
    const now = Date.now();
    const key: StoredSshKey = {
      id: randomUUID(),
      name: req.name.trim() || base,
      type,
      bits: null,
      comment,
      fingerprint: keyFingerprint,
      privateKeyPath,
      publicKeyPath,
      tags:
        req.tags
          ?.map((tag) => tag.trim())
          .filter(Boolean)
          .slice(0, 20) ?? [],
      passphraseCiphertext,
      createdAt: now,
      updatedAt: now,
    };
    const state = await store.load();
    try {
      await store.save({ keys: [key, ...state.keys] });
    } catch (err) {
      // DataStore updates its cache before writing; restore it even if the disk is still unavailable.
      await store.save(state).catch(() => undefined);
      throw err;
    }
    return dto(key);
  } catch (err) {
    const cleanup = await Promise.allSettled([
      ...(dest ? [dest.close()] : []),
      fsp.rm(privateKeyPath, { force: true }),
      ...(publicCreated ? [fsp.rm(publicKeyPath, { force: true })] : []),
    ]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length) {
      throw new AggregateError(
        [err, ...failures.map((failure) => failure.reason)],
        `SSH key import failed and cleanup failed for ${privateKeyPath} or ${publicKeyPath}`,
        { cause: err },
      );
    }
    throw err;
  }
}

async function updateSshKeyImpl(req: SshKeyUpdateRequest): Promise<SshKey> {
  const state = await store.load();
  const key = state.keys.find((item) => item.id === req.id);
  if (!key) throw new Error("SSH key not found");
  if (typeof req.name === "string") {
    const name = req.name.trim();
    if (!name) throw new Error("SSH key name cannot be empty");
    key.name = name;
  }
  if (Array.isArray(req.tags)) {
    key.tags = req.tags
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  key.updatedAt = Date.now();
  await store.save({ keys: state.keys });
  return dto(key);
}

async function deleteSshKeyImpl(id: string): Promise<{ ok: true }> {
  const state = await store.load();
  const key = state.keys.find((item) => item.id === id);
  if (!key) throw new Error("SSH key not found");
  await ensureManagedDir();
  if (
    path.dirname(path.resolve(key.privateKeyPath)) !== path.resolve(managedDir()) ||
    path.resolve(key.publicKeyPath) !== `${path.resolve(key.privateKeyPath)}.pub`
  )
    throw new Error("Refusing to delete files outside the managed SSH key folder");
  await fsp.rm(key.privateKeyPath, { force: true });
  await fsp.rm(key.publicKeyPath, { force: true });
  await store.save({ keys: state.keys.filter((item) => item.id !== id) });
  return { ok: true };
}

export const generateSshKey = (req: SshKeyGenerateRequest): Promise<SshKey> =>
  serializeMutation(() => generateSshKeyImpl(req));
export const importSshKey = (req: SshKeyImportRequest): Promise<SshKey> =>
  serializeMutation(() => importSshKeyImpl(req));
export const updateSshKey = (req: SshKeyUpdateRequest): Promise<SshKey> =>
  serializeMutation(() => updateSshKeyImpl(req));
export const deleteSshKey = (id: string): Promise<{ ok: true }> => serializeMutation(() => deleteSshKeyImpl(id));
