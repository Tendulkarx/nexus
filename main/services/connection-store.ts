/**
 * Persists connection profiles and folders, encrypting each profile's secret
 * with the CredentialVault. All renderer-facing results are DTOs with the
 * secret stripped (replaced by a `hasSecret` flag).
 */
import { randomUUID } from "crypto";

import { DataStore } from "./data-store.js";
import { credentialVault } from "./credential-vault.js";

import type {
  ConnectionInput,
  ConnectionProfile,
  ConnectionProfileDTO,
  ConnectionsListResult,
  Folder,
  JumpHost,
  JumpHostDTO,
  JumpHostInput,
} from "@shared/ipc-contract";

interface ConnectionFile {
  version: number;
  folders: Folder[];
  profiles: ConnectionProfile[];
}

const DEFAULT_FILE: ConnectionFile = { version: 1, folders: [], profiles: [] };

function toJumpHostDTO(jumpHost: JumpHost): JumpHostDTO {
  const { secret, ...rest } = jumpHost;
  return { ...rest, hasSecret: Boolean(secret) };
}

function toDTO(profile: ConnectionProfile): ConnectionProfileDTO {
  const { secret, jumpHost, ...rest } = profile;
  return { ...rest, hasSecret: Boolean(secret), jumpHost: jumpHost ? toJumpHostDTO(jumpHost) : null };
}

export class ConnectionStore {
  private store = new DataStore<ConnectionFile>("connections.json", DEFAULT_FILE);
  private deleteListeners = new Set<(ids: string[]) => void>();

  /** Called with the ids of profiles that were deleted, here or by connection sync (saved tunnels go with them). */
  onProfilesDeleted(listener: (ids: string[]) => void): () => void {
    this.deleteListeners.add(listener);
    return () => this.deleteListeners.delete(listener);
  }

  private announceDeleted(ids: string[]): void {
    if (ids.length === 0) return;
    for (const listener of this.deleteListeners) {
      try {
        listener(ids);
      } catch {
        // A listener's failure mustn't undo or block the delete.
      }
    }
  }

  private async data(): Promise<ConnectionFile> {
    return this.store.load();
  }

  /**
   * Backend-only: true when connections.json was unreadable at launch and this
   * store started empty (the bad file was kept aside — see data-store.ts).
   * Connection sync must not read that emptiness as "every profile was deleted".
   */
  async wasRecoveredFromCorruption(): Promise<boolean> {
    await this.store.load();
    return this.store.recovered !== null;
  }

  async list(): Promise<ConnectionsListResult> {
    const data = await this.data();
    return {
      profiles: data.profiles.map(toDTO),
      folders: data.folders,
    };
  }

  async get(id: string): Promise<ConnectionProfileDTO | null> {
    const data = await this.data();
    const profile = data.profiles.find((p) => p.id === id);
    return profile ? toDTO(profile) : null;
  }

  /** Backend-only: returns the full profile including encrypted secret. */
  async getRaw(id: string): Promise<ConnectionProfile | null> {
    const data = await this.data();
    return data.profiles.find((p) => p.id === id) ?? null;
  }

  private async buildJumpHost(input: JumpHostInput): Promise<JumpHost> {
    return {
      host: input.host,
      port: input.port,
      username: input.username,
      authType: input.authType,
      privateKeyPath: input.privateKeyPath ?? null,
      secret: input.secret ? await credentialVault.encrypt(input.secret) : null,
    };
  }

  async create(input: ConnectionInput): Promise<ConnectionProfileDTO> {
    const data = await this.data();
    const profile: ConnectionProfile = {
      id: randomUUID(),
      name: input.name,
      protocol: input.protocol,
      host: input.host,
      port: input.port,
      username: input.username,
      authType: input.authType,
      privateKeyPath: input.privateKeyPath ?? null,
      folderId: input.folderId ?? null,
      tags: input.tags ?? [],
      defaultRemotePath: input.defaultRemotePath ?? null,
      color: input.color ?? null,
      lastConnectedAt: null,
      updatedAt: Date.now(),
      secret: input.secret ? await credentialVault.encrypt(input.secret) : null,
      jumpHost: input.jumpHost ? await this.buildJumpHost(input.jumpHost) : null,
      agentForward: input.agentForward ?? false,
      x11Forward: input.x11Forward ?? false,
      onConnectCommand: input.onConnectCommand ?? null,
    };
    data.profiles.push(profile);
    await this.store.save(data);
    return toDTO(profile);
  }

  async update(id: string, patch: Partial<ConnectionInput>): Promise<ConnectionProfileDTO> {
    const data = await this.data();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) throw new Error(`Connection profile not found: ${id}`);

    if (patch.name !== undefined) profile.name = patch.name;
    if (patch.protocol !== undefined) profile.protocol = patch.protocol;
    if (patch.host !== undefined) profile.host = patch.host;
    if (patch.port !== undefined) profile.port = patch.port;
    if (patch.username !== undefined) profile.username = patch.username;
    if (patch.authType !== undefined) profile.authType = patch.authType;
    if (patch.privateKeyPath !== undefined) profile.privateKeyPath = patch.privateKeyPath;
    if (patch.folderId !== undefined) profile.folderId = patch.folderId;
    if (patch.tags !== undefined) profile.tags = patch.tags;
    if (patch.defaultRemotePath !== undefined) profile.defaultRemotePath = patch.defaultRemotePath;
    if (patch.color !== undefined) profile.color = patch.color;
    if (patch.agentForward !== undefined) profile.agentForward = patch.agentForward;
    if (patch.x11Forward !== undefined) profile.x11Forward = patch.x11Forward;
    if (patch.onConnectCommand !== undefined) profile.onConnectCommand = patch.onConnectCommand;
    // Only re-encrypt when a non-empty secret is supplied; undefined leaves it unchanged.
    if (patch.secret !== undefined && patch.secret !== null && patch.secret !== "") {
      profile.secret = await credentialVault.encrypt(patch.secret);
    }
    if (patch.jumpHost !== undefined) {
      if (patch.jumpHost === null) {
        profile.jumpHost = null;
      } else {
        // A blank secret on an edit means "keep the existing one", same as the profile's own secret above.
        const existingSecret = profile.jumpHost?.secret ?? null;
        profile.jumpHost = {
          host: patch.jumpHost.host,
          port: patch.jumpHost.port,
          username: patch.jumpHost.username,
          authType: patch.jumpHost.authType,
          privateKeyPath: patch.jumpHost.privateKeyPath ?? null,
          secret: patch.jumpHost.secret ? await credentialVault.encrypt(patch.jumpHost.secret) : existingSecret,
        };
      }
    }

    profile.updatedAt = Date.now();
    await this.store.save(data);
    return toDTO(profile);
  }

  async delete(id: string): Promise<void> {
    const data = await this.data();
    const before = data.profiles.length;
    data.profiles = data.profiles.filter((p) => p.id !== id);
    await this.store.save(data);
    if (data.profiles.length < before) this.announceDeleted([id]);
  }

  /** Backend-only: full profiles/folders including encrypted secrets, for connection-sync-service to build its local view. */
  async listRaw(): Promise<{ profiles: ConnectionProfile[]; folders: Folder[] }> {
    const data = await this.data();
    return { profiles: data.profiles, folders: data.folders };
  }

  /**
   * Backend-only: applies a batch of already-fully-formed records from
   * connection-sync-service in one save — used instead of create()/update()
   * because sync already has real ids/updatedAt/secrets (vault-encrypted for
   * THIS machine) resolved by the merge, and must not have them regenerated.
   */
  async applySync(changes: {
    upsertProfiles: ConnectionProfile[];
    deleteProfileIds: string[];
    upsertFolders: Folder[];
  }): Promise<void> {
    if (
      changes.upsertProfiles.length === 0 &&
      changes.deleteProfileIds.length === 0 &&
      changes.upsertFolders.length === 0
    ) {
      return;
    }
    const data = await this.data();
    const deleted: string[] = [];
    if (changes.deleteProfileIds.length > 0) {
      const deleteIds = new Set(changes.deleteProfileIds);
      for (const p of data.profiles) if (deleteIds.has(p.id)) deleted.push(p.id);
      data.profiles = data.profiles.filter((p) => !deleteIds.has(p.id));
    }
    for (const profile of changes.upsertProfiles) {
      const idx = data.profiles.findIndex((p) => p.id === profile.id);
      if (idx === -1) data.profiles.push(profile);
      else data.profiles[idx] = profile;
    }
    for (const folder of changes.upsertFolders) {
      const idx = data.folders.findIndex((f) => f.id === folder.id);
      if (idx === -1) data.folders.push(folder);
      else data.folders[idx] = folder;
    }
    await this.store.save(data);
    this.announceDeleted(deleted);
  }

  async moveToFolder(id: string, folderId: string | null): Promise<ConnectionProfileDTO> {
    return this.update(id, { folderId });
  }

  /**
   * Backend-only: saves a password the user typed at a sign-in prompt and
   * asked to remember, as the profile's secret or its jump host's. Only for
   * password sign-in (for a key profile the secret is the key's passphrase).
   */
  async rememberPassword(id: string, role: "target" | "jump", password: string): Promise<void> {
    const data = await this.data();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) return;
    const holder = role === "jump" ? profile.jumpHost : profile;
    if (!holder || holder.authType !== "password") return;
    holder.secret = await credentialVault.encrypt(password);
    profile.updatedAt = Date.now();
    await this.store.save(data);
  }

  /** Backend-only: records a successful session:connect. Not part of ConnectionInput — never user-editable. */
  async recordConnected(id: string): Promise<void> {
    const data = await this.data();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) return;
    profile.lastConnectedAt = Date.now();
    await this.store.save(data);
  }

  async createFolder(name: string, parentId: string | null = null): Promise<Folder> {
    const data = await this.data();
    const folder: Folder = { id: randomUUID(), name, parentId, updatedAt: Date.now() };
    data.folders.push(folder);
    await this.store.save(data);
    return folder;
  }

  async renameFolder(id: string, name: string): Promise<Folder> {
    const data = await this.data();
    const folder = data.folders.find((f) => f.id === id);
    if (!folder) throw new Error(`Folder not found: ${id}`);
    folder.name = name;
    folder.updatedAt = Date.now();
    await this.store.save(data);
    return folder;
  }

  async deleteFolder(id: string): Promise<void> {
    const data = await this.data();
    const deleted = data.folders.find((f) => f.id === id);
    if (!deleted) return;
    data.folders = data.folders.filter((f) => f.id !== id);
    for (const profile of data.profiles) {
      if (profile.folderId === id) {
        profile.folderId = null;
        profile.updatedAt = Math.max(Date.now(), (profile.updatedAt ?? 0) + 1);
      }
    }
    for (const folder of data.folders) {
      if (folder.parentId === id) {
        folder.parentId = deleted.parentId === folder.id ? null : (deleted.parentId ?? null);
        folder.updatedAt = Math.max(Date.now(), (folder.updatedAt ?? 0) + 1);
      }
    }
    await this.store.save(data);
  }
}

export const connectionStore = new ConnectionStore();
