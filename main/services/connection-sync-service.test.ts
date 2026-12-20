import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let userDataDir: string;
let syncDir: string;

vi.mock("electron", () => ({
  app: { getPath: () => userDataDir, on: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
}));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./credential-vault.js", () => ({
  credentialVault: {
    encrypt: vi.fn(async (s: string) => `enc:${s}`),
    decrypt: vi.fn(async (s: string) => s.slice(4)),
  },
}));

const connectionStore = {
  wasRecoveredFromCorruption: vi.fn(async () => false),
  listRaw: vi.fn(async () => ({ profiles: [], folders: [] })),
  applySync: vi.fn(async () => undefined),
};
vi.mock("./connection-store.js", () => ({ connectionStore }));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-conn-sync-"));
  syncDir = path.join(userDataDir, "shared");
  await fs.mkdir(syncDir);
  connectionStore.wasRecoveredFromCorruption.mockResolvedValue(false);
  connectionStore.listRaw.mockResolvedValue({ profiles: [], folders: [] });
});

afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

async function service() {
  const { ConnectionSyncService } = await import("./connection-sync-service.js");
  return new ConnectionSyncService();
}

describe("ConnectionSyncService", () => {
  it("writes the shared file atomically (no temp files left) on a normal cycle", async () => {
    connectionStore.listRaw.mockResolvedValue({
      profiles: [
        {
          id: "p1",
          name: "web",
          protocol: "sftp",
          host: "h",
          port: 22,
          username: "u",
          authType: "password",
          tags: [],
          secret: null,
          updatedAt: 5,
        },
      ],
      folders: [],
    } as never);
    const svc = await service();
    const status = await svc.configure({ folderPath: syncDir, enabled: true, passphrase: "pass phrase" });
    expect(status.lastError).toBeNull();
    expect(await fs.readdir(syncDir)).toEqual(["nexus-connections-sync.json"]);
    const envelope = JSON.parse(await fs.readFile(path.join(syncDir, "nexus-connections-sync.json"), "utf-8"));
    expect(envelope.version).toBe(1);
    stopWatching(svc);
  });

  it("skips the cycle and explains why when connections.json was recovered from corruption", async () => {
    connectionStore.wasRecoveredFromCorruption.mockResolvedValue(true);
    const svc = await service();
    const status = await svc.configure({ folderPath: syncDir, enabled: true, passphrase: "pass phrase" });
    expect(status.lastError).toMatch(/damaged/);
    expect(connectionStore.listRaw).not.toHaveBeenCalled();
    expect(connectionStore.applySync).not.toHaveBeenCalled();
    expect(await fs.readdir(syncDir)).toEqual([]);
    stopWatching(svc);
  });

  it("records a failing cycle as lastError instead of rejecting", async () => {
    connectionStore.listRaw.mockRejectedValue(new Error("disk on fire"));
    const svc = await service();
    const status = await svc.configure({ folderPath: syncDir, enabled: true, passphrase: "pass phrase" });
    expect(status.lastError).toBe("Sync failed: disk on fire");
    expect(status.syncing).toBe(false);
    stopWatching(svc);
  });
});

function stopWatching(svc: object): void {
  (svc as { stopWatcher(): void }).stopWatcher();
}
