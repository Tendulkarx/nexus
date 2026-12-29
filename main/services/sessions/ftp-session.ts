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
 * a private part beside the destination and are renamed on success; uploads go
 * to a private part beside the target and are renamed over it (RNFR/RNTO),
 * swapping via a backup on servers that won't rename onto an existing file.
 */
import * as fsp from "fs/promises";
import * as posix from "path/posix";
import { Writable } from "stream";

import { Client, FileType, type AccessOptions, type FileInfo } from "basic-ftp";

import {
  BaseSession,
  TransferCanceledError,
  type BeforeReplace,
  type BeforeSave,
  type ProgressCallback,
  type TransferResumeContext,
} from "./base-session.js";
import { PART_SUFFIX, uploadBackupPath, uploadTempPath } from "./sftp-transfer.js";
import {
  hashFile,
  hashToWritable,
  localResumePartPath,
  PartialNeedsReviewError,
  registerResume,
  remoteResumePartPath,
} from "./transfer-resume.js";
import { logger } from "../../logger.js";
import { Mutex } from "../concurrency.js";
import { TransferConflictError } from "../transfer-checks.js";

import type { ConnectionProfile } from "@shared/ipc-contract";
import type { DirListing, FsEntry, SessionInfo, TransferFileStamp } from "@shared/ipc-contract";

const canceled = () => new TransferCanceledError();
const unsupportedRestart = (err: unknown): boolean =>
  /\b(?:500|501|502|504)\b|not implemented|unsupported|not supported/i.test(
    err instanceof Error ? err.message : String(err),
  );

/** "rwx" bitmasks from a Unix listing → "755", for SITE CHMOD. */
export function permissionsToOctal(p: FileInfo["permissions"]): string | null {
  if (!p) return null;
  return `${p.user & 7}${p.group & 7}${p.world & 7}`;
}

const SAYS_MISSING = /no such file|not found|does(?: not|n't) exist|cannot find/i;
const SAYS_REFUSED = /denied|permission|not permitted|not allowed|forbidden|access/i;

/**
 * Whether the server's 550s about `remotePath` say outright that nothing is there. A bare 550 also means "not
 * readable" or "not a plain file", so wording that is vague, or mentions access as well, proves nothing. Servers often
 * repeat the path, so a name in it that itself reads like "not found" is taken out first.
 */
export function provesAbsence(remotePath: string, refusals: readonly string[]): boolean {
  const misleading = remotePath.split("/").filter((name) => SAYS_MISSING.test(name));
  const wordings = refusals.map((refusal) => refusal.replaceAll(remotePath, "\0"));
  const saysMissing = (wording: string) =>
    SAYS_MISSING.test(misleading.reduce((text, name) => text.replaceAll(name, "\0"), wording));
  return wordings.some(saysMissing) && !wordings.some((w) => SAYS_REFUSED.test(w));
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

  static async connect(sessionId: string, profile: ConnectionProfile, secret: string | null): Promise<FtpSession> {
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
      port: profile.port || 21,
      jumpHost: null,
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
          if (client.closed && this.transferClient === client) this.transferClientDead = true;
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

  /**
   * FTP has no stat. SIZE and MDTM answer for a file (to the second, following links); when either isn't
   * supported or refuses, the parent's listing decides, where times are often only to the minute.
   * When it isn't listed, throws unless the server refuses the path itself and says in words that it doesn't
   * exist (see provesAbsence). The listing never counts as proof: it can be filtered or cut short.
   */
  async stat(remotePath: string): Promise<TransferFileStamp | null> {
    return this.withBrowseClient(async (c) => {
      let size: number | null = null;
      let refusal: string | null = null;
      try {
        size = await c.size(remotePath);
        const modified = (await c.lastMod(remotePath)).getTime();
        if (Number.isFinite(modified)) return { size, mtime: modified, isDir: false };
      } catch (err) {
        if (c.closed) throw err;
        if ((err as { code?: unknown }).code === 550) refusal = err instanceof Error ? err.message : String(err);
      }
      const items = await c.list(posix.dirname(remotePath));
      const found = items.find((i) => i.name === posix.basename(remotePath));
      if (!found) {
        if (size !== null) return { size, mtime: 0, isDir: false };
        const probe = await this.probeRename(c, remotePath);
        const refusals = [refusal, probe.refusal].filter((r) => r !== null);
        if (probe.exists || probe.refusal === null || !provesAbsence(remotePath, refusals)) {
          throw new Error(`The server doesn't say whether ${remotePath} exists`);
        }
        return null;
      }
      return { size: found.size, mtime: found.modifiedAt?.getTime() ?? 0, isDir: found.type === FileType.Directory };
    });
  }

  /**
   * Asks about the path itself with RNFR, which servers accept only for something that exists, even if it's
   * unreadable or left out of listings. Nothing is renamed without an RNTO. `refusal` is the server's 550, if any.
   */
  private async probeRename(client: Client, remotePath: string): Promise<{ exists: boolean; refusal: string | null }> {
    try {
      await client.send(`RNFR ${remotePath}`);
      return { exists: true, refusal: null };
    } catch (err) {
      if (client.closed) throw err;
      const refused = (err as { code?: unknown }).code === 550;
      return { exists: false, refusal: refused ? (err instanceof Error ? err.message : String(err)) : null };
    }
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
    beforeReplace?: BeforeReplace,
    resume?: TransferResumeContext,
  ): Promise<void> {
    const total = (await fsp.stat(localPath)).size;
    await this.atomicUpload(localPath, remotePath, (bytes) => onProgress(bytes, total), signal, beforeReplace, resume);
  }

  async download(
    remotePath: string,
    localPath: string,
    onProgress: ProgressCallback,
    signal: AbortSignal,
    beforeReplace?: BeforeReplace,
    resume?: TransferResumeContext,
  ): Promise<void> {
    let part = localPath + PART_SUFFIX;
    let fingerprint: string | null = null;
    try {
      await this.withTransferClient(signal, async (client) => {
        let total = 0;
        try {
          total = await client.size(remotePath);
        } catch {
          // Server may not support SIZE — progress will report against 0 total.
        }
        if (resume) {
          total ||= resume.sourceStamp?.size ?? 0;
          const currentFingerprint = await hashToWritable((sink) => client.downloadTo(sink, remotePath));
          const state = await registerResume(resume, currentFingerprint, "local", (token) =>
            localResumePartPath(localPath, token),
          );
          fingerprint = currentFingerprint;
          part = localResumePartPath(localPath, state.token);
          let partialSize: number | null = null;
          try {
            const partial = await fsp.lstat(part);
            partialSize = partial.isFile() ? partial.size : -1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              throw new PartialNeedsReviewError("local", part, "The partial could not be inspected.");
            }
          }
          if (partialSize === null && state.needsSave) await resume.save(currentFingerprint, state.token, part);
          let offset = 0;
          if (state.previouslyRecorded && partialSize !== null && partialSize > 0 && partialSize <= total) {
            try {
              const [sourcePrefix, localPrefix] = await Promise.all([
                hashToWritable((sink) => client.downloadTo(sink, remotePath), partialSize),
                hashFile(part, 0, undefined, signal),
              ]);
              if (sourcePrefix === localPrefix) offset = partialSize;
            } catch {
              if (signal.aborted) throw canceled();
              throw new PartialNeedsReviewError("local", part, "The partial could not be verified.");
            }
          }
          if (partialSize !== null && offset === 0) {
            throw new PartialNeedsReviewError("local", part, "The existing partial could not be safely resumed.");
          }
          client.trackProgress((info) => onProgress(offset + info.bytes, total));
          if (offset === 0 || offset < total) {
            try {
              await client.downloadTo(part, remotePath, offset);
            } catch (err) {
              if (offset === 0 || !unsupportedRestart(err)) throw err;
              throw new PartialNeedsReviewError("local", part, "The FTP server refused to resume this download.");
            }
          } else onProgress(total, total);
        } else {
          client.trackProgress((info) => onProgress(info.bytes, total));
          await client.downloadTo(part, remotePath);
        }
      });
      if (fingerprint && (await hashFile(part, 0, undefined, signal)) !== fingerprint) {
        throw new Error("The staged download did not match the source; nothing was replaced.");
      }
      await beforeReplace?.();
      if (signal.aborted) throw canceled();
      await fsp.rename(part, localPath);
    } catch (err) {
      if (!resume) await fsp.rm(part, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async readFile(remotePath: string, maxBytes: number): Promise<Buffer> {
    return this.withTransferClient(undefined, (client) => this.readWith(client, remotePath, maxBytes));
  }

  /** Only call while holding transferLock. */
  private async readWith(client: Client, remotePath: string, maxBytes: number): Promise<Buffer> {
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
  }

  /** Quick-edit / external-editor saves: same atomic path as an upload. */
  async putFile(localPath: string, remotePath: string, beforeSave?: BeforeSave): Promise<void> {
    // The upload holds the transfer client, so the check reads through that one.
    const check =
      beforeSave &&
      ((client: Client) =>
        beforeSave({
          readFile: (path, maxBytes) => this.readWith(client, path, maxBytes),
          fetch: async (path, dest) => void (await client.downloadTo(dest, path)),
        }));
    await this.atomicUpload(localPath, remotePath, () => {}, new AbortController().signal, check);
  }

  private async atomicUpload(
    localPath: string,
    remotePath: string,
    onBytes: (bytes: number) => void,
    signal: AbortSignal,
    /** Gets the transfer client held here. Transfers' own checks use the browse client, so neither can deadlock. */
    beforeReplace?: (client: Client) => Promise<"absent" | void>,
    resume?: TransferResumeContext,
  ): Promise<void> {
    let temp = uploadTempPath(remotePath);
    const state = { tempMayExist: false };
    try {
      await this.withTransferClient(signal, async (client) => {
        const mode = await this.existingMode(client, remotePath);
        const total = (await fsp.stat(localPath)).size;
        let offset = 0;
        let fingerprint: string | null = null;
        if (resume) {
          fingerprint = await hashFile(localPath, 0, undefined, signal);
          const recorded = await registerResume(resume, fingerprint, "remote", (token) =>
            remoteResumePartPath(remotePath, token),
          );
          temp = remoteResumePartPath(remotePath, recorded.token);
          let partialSize: number | null = null;
          try {
            const entries = await this.withBrowseClient((browse) => browse.list(posix.dirname(temp)));
            const knownFile = entries.find(
              (entry) => entry.name === posix.basename(temp) && entry.type === FileType.File,
            );
            if (knownFile) {
              const partial = await this.stat(temp);
              partialSize = partial && !partial.isDir ? partial.size : -1;
            } else {
              const found = await this.stat(temp);
              partialSize = found === null ? null : -1;
            }
          } catch {
            partialSize = -1;
          }
          if (partialSize === null && recorded.needsSave) await resume.save(fingerprint, recorded.token, temp);
          if (recorded.previouslyRecorded && partialSize !== null && partialSize > 0 && partialSize <= total) {
            try {
              const [sourcePrefix, remotePrefix] = await Promise.all([
                hashFile(localPath, 0, partialSize - 1, signal),
                hashToWritable((sink) => client.downloadTo(sink, temp)),
              ]);
              if (sourcePrefix === remotePrefix) offset = partialSize;
            } catch {
              offset = 0;
            }
          }
          if (partialSize !== null && offset === 0) {
            throw new PartialNeedsReviewError("remote", temp, "The partial could not be safely verified or resumed.");
          }
        }
        client.trackProgress((info) => onBytes(offset + info.bytes));
        state.tempMayExist = true;
        if (offset > 0) {
          try {
            await client.appendFrom(localPath, temp, { localStart: offset });
          } catch (err) {
            if (!resume || !fingerprint || !unsupportedRestart(err)) throw err;
            throw new PartialNeedsReviewError("remote", temp, "The FTP server refused to resume this upload.");
          }
        } else {
          await client.uploadFrom(localPath, temp);
        }
        client.trackProgress();
        if (fingerprint && (await hashToWritable((sink) => client.downloadTo(sink, temp))) !== fingerprint) {
          throw new Error("The staged upload did not match the source; nothing was replaced.");
        }
        if (mode) await client.sendIgnoringError(`SITE CHMOD ${mode} ${temp}`);
        // Last, so as little as possible can happen between the check and the rename.
        const found = await beforeReplace?.(client);
        if (signal.aborted) throw canceled();
        // A check that stopped reading part-way leaves its client unusable; this reconnects then.
        const live = await this.getTransferClient();
        if (signal.aborted) throw canceled();
        await this.replace(live, temp, remotePath, found === "absent");
        state.tempMayExist = false;
      });
    } catch (err) {
      if (state.tempMayExist && !resume) await this.removeQuietly(temp);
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

  /**
   * RNFR/RNTO temp → target; servers that refuse to replace an existing file get a backup-and-swap, unless
   * nothing was supposed to be there: then whatever is in the way is something nobody agreed to replace.
   */
  private async replace(client: Client, temp: string, target: string, expectAbsent: boolean): Promise<void> {
    try {
      await client.rename(temp, target);
      return;
    } catch (firstErr) {
      if (expectAbsent) {
        if (!(await this.probeRename(client, target)).exists) throw firstErr;
        throw new TransferConflictError({ reason: "destination-unverified", source: null, destination: null });
      }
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
