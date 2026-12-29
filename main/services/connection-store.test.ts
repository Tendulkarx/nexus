import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let userDataDir: string;
vi.mock("electron", () => ({ app: { getPath: () => userDataDir, on: vi.fn() } }));
vi.mock("./credential-vault.js", () => ({
  credentialVault: { encrypt: vi.fn(async (s: string) => `enc(${s})`), decrypt: vi.fn() },
}));

import { ConnectionStore } from "./connection-store.js";

import type { ConnectionInput } from "@shared/ipc-contract";

const input: ConnectionInput = {
  name: "web",
  protocol: "ssh",
  host: "web-1",
  port: 22,
  username: "deploy",
  authType: "password",
  tags: [],
  jumpHost: { host: "bastion", port: 22, username: "jump", authType: "password" },
};

beforeEach(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-connection-store-"));
});
afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

describe("ConnectionStore", () => {
  it("rememberPassword saves a typed password on the profile or its jump host, only for password sign-in", async () => {
    const store = new ConnectionStore();
    const { id } = await store.create(input);
    await store.rememberPassword(id, "target", "pw1");
    await store.rememberPassword(id, "jump", "pw2");
    let raw = await store.getRaw(id);
    expect(raw?.secret).toBe("enc(pw1)");
    expect(raw?.jumpHost?.secret).toBe("enc(pw2)");

    // A key profile's secret is the key passphrase: a typed password must not overwrite it.
    const key = await store.create({
      ...input,
      authType: "key",
      privateKeyPath: "/k",
      secret: "passphrase",
      jumpHost: null,
    });
    await store.rememberPassword(key.id, "target", "nope");
    await store.rememberPassword(key.id, "jump", "nope");
    raw = await store.getRaw(key.id);
    expect(raw?.secret).toBe("enc(passphrase)");
    await expect(store.rememberPassword("missing", "target", "x")).resolves.toBeUndefined();
  });

  it("stores an agent profile with no secret and no key path", async () => {
    const store = new ConnectionStore();
    const dto = await store.create({ ...input, authType: "agent", jumpHost: null });
    expect(dto).toMatchObject({ authType: "agent", hasSecret: false, privateKeyPath: null });
  });

  it("announces deleted profiles, from delete() and from sync", async () => {
    const store = new ConnectionStore();
    const deleted: string[][] = [];
    store.onProfilesDeleted((ids) => void deleted.push(ids));
    const a = await store.create(input);
    const b = await store.create(input);
    await store.delete(a.id);
    await store.delete("not-there");
    await store.applySync({ upsertProfiles: [], deleteProfileIds: [b.id, "unknown"], upsertFolders: [] });
    expect(deleted).toEqual([[a.id], [b.id]]);
  });

  it("deletes a folder without deleting its connections or nested folders", async () => {
    const store = new ConnectionStore();
    const parent = await store.createFolder("Parent");
    const folder = await store.createFolder("Folder", parent.id);
    const child = await store.createFolder("Child", folder.id);
    const profile = await store.create({ ...input, folderId: folder.id });
    const previousProfileUpdatedAt = profile.updatedAt ?? 0;
    const previousChildUpdatedAt = child.updatedAt ?? 0;
    await store.deleteFolder(folder.id);
    const result = await store.list();
    expect(result.profiles.find((item) => item.id === profile.id)?.folderId).toBeNull();
    expect(result.profiles.find((item) => item.id === profile.id)?.updatedAt).toBeGreaterThan(previousProfileUpdatedAt);
    expect(result.folders.find((item) => item.id === child.id)?.parentId).toBe(parent.id);
    expect(result.folders.find((item) => item.id === child.id)?.updatedAt).toBeGreaterThan(previousChildUpdatedAt);
    expect(result.folders.some((item) => item.id === folder.id)).toBe(false);
  });
});
