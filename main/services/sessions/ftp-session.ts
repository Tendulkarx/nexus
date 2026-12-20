/**
 * FTP/FTPS session backed by basic-ftp. Uses two control connections: one for
 * browsing and one for transfers, so a long transfer never blocks navigation.
 * FTP has no interactive shell, so this session does not support terminals.
 *
 * A basic-ftp Client runs one task at a time ("User launched a task while
 * another one is still running"), so each client sits behind its own FIFO
 * mutex: transfers, readFile and putFile queue for the transfer client, and
 * listings and other browse operations queue for the browse client. The
 * transfer client is created lazily inside its mutex, so concurrent first
 * calls can't create (and leak) two. Cancelling a transfer closes the client
 * only while that transfer holds it; queued transfers then get a fresh one,
 * and a transfer cancelled while still queued never runs.
 *
 * Transfers are atomic like SFTP's (see sftp-transfer.ts): downloads go to
 * "<dest>.nexus-part" and are renamed on success; uploads go to
 * ".<name>.nexus-part" beside the target and are renamed over it (RNFR/RNTO),
 * swapping via a backup on servers that won't rename onto an existing file.
 */
import * as fsp from "fs/promises";
import * as posix from "path/posix";
import { Writable } from "stream";

import { Client, FileType, type AccessOptions, type FileInfo } from "basic-ftp";

import { BaseSession, TransferCanceledError, type ProgressCallback } from "./base-session.js";
import { PART_SUFFIX, uploadBackupPath, uploadTempPath } from "./sftp-transfer.js";
import { logger } from "../../logger.js";
import { Mutex } from "../concurrency.js";

import type { ConnectionProfile } from "@shared/ipc-contract";
import type { DirListing, FsEntry, SessionInfo } from "@shared/ipc-contract";

const canceled = () => new TransferCanceledError();

/** "rwx" bitmasks from a Unix listing → "755", for SITE CHMOD. */
export function permissionsToOctal(p: FileInfo["permissions"]): string | null {
  if (!p) return null;
  return `${p.user & 7}${p.group & 7}${p.world & 7}`;
}

export class FtpSession extends BaseSession {
  readonly info: SessionInfo;
  private browseClient: Client;
  private readonly browseLock = new Mutex();
  private transferClient: Client | null = null;
  private transferClientDead = false;
  private readonly transferLock = new Mutex();

  private constructor(
    browseClient: Client,
    info: SessionInfo,
    private readonly access: AccessOptions,
  ) {
    super();
    this.browseClient = browseClient;
    this.info = info;
  }

  static async connect(
    sessionId: string,
    profile: ConnectionProfile,
    secret: string | null,
  ): Promise<FtpSession> {
    const access: AccessOptions = {
      host: profile.host,
      port: profile.port || 21,
      user: profile.username,
      password: secret ?? "",
      secure: profile.protocol === "ftps",
    };

    const browseClient = new Client(30_000);
    let home: string;
    try {
      await browseClient.access(access);
      home = await browseClient.pwd();
    } catch (err) {
      browseClient.close();
      throw err;
    }

    const info: SessionInfo = {
      sessionId,
      profileId: profile.id,
      name: profile.name,
      protocol: profile.protocol,
      host: profile.host,
      username: profile.username,
      homeDir: home || "/",
      supportsTerminal: false,
      kind: "file",
    };
    return new FtpSession(browseClient, info, access);
  }

  /** Only call while holding transferLock. */
  private async getTransferClient(): Promise<Client> {
    if (!this.transferClient || this.transferClientDead || this.transferClient.closed) {
      this.transferClient?.close();
      const client = new Client(0); // no idle timeout during long transfers
      try {
        await client.access(this.access);
      } catch (err) {
        client.close();
        throw err;
      }
      this.transferClient = client;
      this.transferClientDead = false;
    }
    return this.transferClient;
  }

  /** Runs `task` with exclusive use of the transfer client; `signal` aborts it whether queued or running. */
  private withTransferClient<R>(signal: AbortSignal | undefined, task: (client: Client) => Promise<R>): Promise<R> {
    return this.transferLock.run(
      async () => {
        if (signal?.aborted) throw canceled();
        const client = await this.getTransferClient();
        if (signal?.aborted) throw canceled();
        // Closing the client is the only way to stop an in-flight basic-ftp task.
        const onAbort = () => {
          this.transferClientDead = true;
          client.close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await task(client);
        } catch (err) {
          if (signal?.aborted) throw canceled();
          throw err;
        } finally {
          client.trackProgress();
          signal?.removeEventListener("abort", onAbort);
          if (client.closed) this.transferClientDead = true;
        }
      },
      signal,
      canceled,
    );
  }

  private withBrowseClient<R>(task: (client: Client) => Promise<R>): Promise<R> {
    return this.browseLock.run(() => task(this.browseClient));
  }

  async list(remotePath: string): Promise<DirListing> {
    const items = await this.withBrowseClient((c) => c.list(remotePath));
    const entries: FsEntry[] = items.map((item) => ({
      name: item.name,
      path: posix.join(remotePath, item.name),
      isDir: item.type === FileType.Directory,
      size: item.size,
      mtime: item.modifiedAt ? item.modifiedAt.getTime() : 0,
      symlink: item.type === FileType.SymbolicLink,
    }));
    return { path: remotePath, entries };
  }

  async mkdir(remotePath: string): Promise<void> {
    await this.withBrowseClient((c) => c.ensureDir(remotePath));
  }

  async rename(from: string, to: string): Promise<void> {
    await this.withBrowseClient((c) => c.rename(from, to));
  }

  async delete(remotePath: string, isDir: boolean): Promise<void> {
    await this.withBrowseClient(async (c) => {
      if (isDir) await c.removeDir(remotePath);
      else await c.remove(remotePath);
    });
  }

  async upload(
    localPath: string,
    remotePath: string,
    onProgress: ProgressCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const total = (await fsp.stat(localPath)).size;
    await this.atomicUpload(localPath, remotePath, (bytes) => onProgress(bytes, total), signal);
  }

  async download(
    remotePath: string,
    localPath: string,
    onProgress: ProgressCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const part = localPath + PART_SUFFIX;
    try {
      await this.withTransferClient(signal, async (client) => {
        let total = 0;
        try {
          total = await client.size(remotePath);
        } catch {
          // Server may not support SIZE — progress will report against 0 total.
        }
        client.trackProgress((info) => onProgress(info.bytes, total));
        await client.downloadTo(part, remotePath);
      });
      if (signal.aborted) throw canceled();
      await fsp.rename(part, localPath);
    } catch (err) {
      await fsp.rm(part, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async readFile(remotePath: string, maxBytes: number): Promise<Buffer> {
    return this.withTransferClient(undefined, async (client) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let capped = false;
      const sink = new Writable({
        write: (chunk: Buffer, _enc, cb) => {
          chunks.push(chunk);
          total += chunk.length;
          if (total >= maxBytes && !capped) {
            capped = true;
            this.transferClientDead = true; // aborting mid-download taints the client
            sink.destroy();
          }
          cb();
        },
      });
      try {
        await client.downloadTo(sink, remotePath);
      } catch (err) {
        if (!capped) throw err;
      }
      return Buffer.concat(chunks).subarray(0, maxBytes);
    });
  }

  /** Quick-edit / external-editor saves: same atomic path as an upload. */
  async putFile(localPath: string, remotePath: string): Promise<void> {
    await this.atomicUpload(localPath, remotePath, () => {}, new AbortController().signal);
  }

  private async atomicUpload(
    localPath: string,
    remotePath: string,
    onBytes: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const temp = uploadTempPath(remotePath);
    const state = { tempMayExist: false };
    try {
      await this.withTransferClient(signal, async (client) => {
        const mode = await this.existingMode(client, remotePath);
        client.trackProgress((info) => onBytes(info.bytes));
        state.tempMayExist = true;
        await client.uploadFrom(localPath, temp);
        client.trackProgress();
        if (signal.aborted) throw canceled();
        if (mode) await client.sendIgnoringError(`SITE CHMOD ${mode} ${temp}`);
        await this.replace(client, temp, remotePath);
        state.tempMayExist = false;
      });
    } catch (err) {
      if (state.tempMayExist) await this.removeQuietly(temp);
      throw err;
    }
  }

  /** The existing target's Unix mode ("644"), or null if it's new or the server doesn't say. Refuses a folder. */
  private async existingMode(client: Client, remotePath: string): Promise<string | null> {
    let items: FileInfo[];
    try {
      items = await client.list(posix.dirname(remotePath));
    } catch {
      return null;
    }
    const existing = items.find((i) => i.name === posix.basename(remotePath));
    if (existing?.type === FileType.Directory) throw new Error(`${remotePath} is a folder`);
    return permissionsToOctal(existing?.permissions);
  }

  /** RNFR/RNTO temp → target; servers that refuse to replace an existing file get a backup-and-swap. */
  private async replace(client: Client, temp: string, target: string): Promise<void> {
    try {
      await client.rename(temp, target);
      return;
    } catch (firstErr) {
      const backup = uploadBackupPath(target);
      try {
        await client.rename(target, backup);
      } catch {
        throw firstErr; // the target couldn't be moved either: the original failure is the real one
      }
      try {
        await client.rename(temp, target);
      } catch (err) {
        await client
          .rename(backup, target)
          .catch((restoreErr) =>
            logger.error("ftp", "Couldn't restore the original after a failed upload", { target, restoreErr }),
          );
        throw err;
      }
      await client.remove(backup, true);
    }
  }

  /** After a failed or cancelled upload. The transfer client may be closed (cancel), so this uses the browse client. */
  private async removeQuietly(remotePath: string): Promise<void> {
    try {
      await this.withBrowseClient((c) => c.remove(remotePath, true));
    } catch (err) {
      logger.warn("ftp", "Couldn't remove a partial upload", { remotePath, err });
    }
  }

  async close(): Promise<void> {
    try {
      this.browseClient.close();
    } catch {
      // Best-effort.
    }
    try {
      this.transferClient?.close();
    } catch {
      // Best-effort.
    }
  }
}
