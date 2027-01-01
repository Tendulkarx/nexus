/**
 * Builds and applies portable connection-profile export files (backup / move
 * to another machine). See ConnectionsExportRequest/ConnectionsImportRequest
 * in ipc-contract.ts for the secrets-are-opt-in rationale; the actual
 * password-based re-encryption lives in connection-export-crypto.ts.
 */
import * as fs from "fs/promises";

import { connectionStore } from "./connection-store.js";
import { credentialVault } from "./credential-vault.js";
import {
  generateKdfParams,
  deriveExportKey,
  encryptSecret,
  decryptSecret,
  type KdfParams,
  type EncryptedPayload,
} from "./connection-export-crypto.js";
import { coerceConnectionInput } from "./connection-input.js";

import type {
  AuthType,
  ConnectionInput,
  ConnectionsExportRequest,
  ConnectionsExportResult,
  ConnectionsImportRequest,
  ConnectionsImportResult,
  Protocol,
} from "@shared/ipc-contract";

interface ExportedJumpHost {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  privateKeyPath: string | null;
  secret: EncryptedPayload | null;
}

interface ExportedProfile {
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  privateKeyPath: string | null;
  folderId: string | null;
  tags: string[];
  defaultRemotePath: string | null;
  color: string | null;
  secret: EncryptedPayload | null;
  jumpHost: ExportedJumpHost | null;
}

interface ExportFileFolder {
  id: string;
  name: string;
}

interface ExportFile {
  version: 1;
  exportedAt: number;
  secretsIncluded: boolean;
  kdf?: KdfParams;
  folders: ExportFileFolder[];
  profiles: ExportedProfile[];
}

/** Encrypts a vault secret for export, or returns null when it's absent or being omitted. */
async function exportSecret(
  vaultSecret: string | null | undefined,
  key: Buffer | null,
): Promise<EncryptedPayload | null> {
  if (!vaultSecret || !key) return null;
  const plaintext = await credentialVault.decrypt(vaultSecret);
  if (plaintext === null) return null;
  return encryptSecret(plaintext, key);
}

export async function exportConnections(request: ConnectionsExportRequest): Promise<ConnectionsExportResult> {
  if (request.includeSecrets && !request.password) {
    throw new Error("An export password is required to include secrets");
  }

  const { profiles: allProfiles, folders: allFolders } = await connectionStore.list();
  const selectedIds = request.profileIds ? new Set(request.profileIds) : null;
  const selectedDTOs = selectedIds ? allProfiles.filter((p) => selectedIds.has(p.id)) : allProfiles;

  const kdf = request.includeSecrets ? generateKdfParams() : undefined;
  const key = request.includeSecrets && kdf && request.password ? await deriveExportKey(request.password, kdf) : null;

  const usedFolderIds = new Set<string>();
  const profiles: ExportedProfile[] = [];
  for (const dto of selectedDTOs) {
    const raw = await connectionStore.getRaw(dto.id);
    if (!raw) continue;
    if (raw.folderId) usedFolderIds.add(raw.folderId);
    profiles.push({
      name: raw.name,
      protocol: raw.protocol,
      host: raw.host,
      port: raw.port,
      username: raw.username,
      authType: raw.authType,
      privateKeyPath: raw.privateKeyPath ?? null,
      folderId: raw.folderId ?? null,
      tags: raw.tags,
      defaultRemotePath: raw.defaultRemotePath ?? null,
      color: raw.color ?? null,
      secret: await exportSecret(raw.secret, key),
      jumpHost: raw.jumpHost
        ? {
            host: raw.jumpHost.host,
            port: raw.jumpHost.port,
            username: raw.jumpHost.username,
            authType: raw.jumpHost.authType,
            privateKeyPath: raw.jumpHost.privateKeyPath ?? null,
            secret: await exportSecret(raw.jumpHost.secret, key),
          }
        : null,
    });
  }

  const folders: ExportFileFolder[] = allFolders
    .filter((f) => usedFolderIds.has(f.id))
    .map((f) => ({ id: f.id, name: f.name }));

  const file: ExportFile = {
    version: 1,
    exportedAt: Date.now(),
    secretsIncluded: request.includeSecrets,
    kdf,
    folders,
    profiles,
  };

  await fs.writeFile(request.filePath, JSON.stringify(file, null, 2), "utf-8");
  return { profileCount: profiles.length, folderCount: folders.length };
}

function isExportFile(value: unknown): value is ExportFile {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as ExportFile).version === 1 &&
    Array.isArray((value as ExportFile).folders) &&
    Array.isArray((value as ExportFile).profiles)
  );
}

export async function importConnections(request: ConnectionsImportRequest): Promise<ConnectionsImportResult> {
  const raw = await fs.readFile(request.filePath, "utf-8");
  let file: unknown;
  try {
    file = JSON.parse(raw);
  } catch {
    throw new Error("Not a valid Nexus connections export file");
  }
  if (!isExportFile(file)) {
    throw new Error("Not a valid Nexus connections export file");
  }

  if (file.secretsIncluded && !request.password) {
    throw new Error("This file's secrets are password-protected — enter the export password to import them");
  }
  const key = file.secretsIncluded && file.kdf && request.password
    ? await deriveExportKey(request.password, file.kdf)
    : null;

  // Fail fast (before creating anything) if the password is wrong — GCM auth-tag
  // verification throws on any secret encrypted with a different key.
  if (key) {
    try {
      for (const p of file.profiles) {
        if (p.secret) decryptSecret(p.secret, key);
        if (p.jumpHost?.secret) decryptSecret(p.jumpHost.secret, key);
      }
    } catch {
      throw new Error("Incorrect password — could not decrypt this file's secrets");
    }
  }

  // Every profile goes through the same coercion as connections:create, and
  // all of them are checked before anything is created, so a bad entry fails
  // the import instead of leaving half of it behind.
  const inputs: ConnectionInput[] = file.profiles.map((p, index) => {
    const candidate: Record<string, unknown> = {
      ...(typeof p === "object" && p !== null ? p : {}),
      secret: p?.secret && key ? decryptSecret(p.secret, key) : undefined,
      jumpHost: p?.jumpHost
        ? { ...p.jumpHost, secret: p.jumpHost.secret && key ? decryptSecret(p.jumpHost.secret, key) : undefined }
        : null,
    };
    try {
      return coerceConnectionInput(candidate, `profile ${index + 1}`);
    } catch (err) {
      const name = typeof p?.name === "string" && p.name ? ` ("${p.name}")` : "";
      throw new Error(`Import file has an invalid profile${name}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  });

  // Folders are imported flat (parentId is dropped): the app's current folder
  // UI has no nesting affordance to preserve anyway (see connection-manager-view.tsx).
  const folderIdMap = new Map<string, string>();
  for (const folder of file.folders) {
    if (typeof folder?.id !== "string" || typeof folder.name !== "string" || !folder.name) continue;
    const created = await connectionStore.createFolder(folder.name, null);
    folderIdMap.set(folder.id, created.id);
  }

  let profileCount = 0;
  for (const input of inputs) {
    await connectionStore.create({
      ...input,
      folderId: input.folderId ? (folderIdMap.get(input.folderId) ?? null) : null,
    });
    profileCount++;
  }

  return { profileCount, folderCount: folderIdMap.size };
}
