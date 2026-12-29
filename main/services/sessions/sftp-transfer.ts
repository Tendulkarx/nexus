/**
 * Cancellable, atomic SFTP uploads and downloads (used by SshSession).
 *
 * Cancellation: ssh2's fastGet/fastPut have no abort, and throwing from their
 * `step` callback is unsafe (an uncaught exception for downloads; for uploads
 * ssh2's packet parser catches it and drops the whole SSH connection). So each
 * transfer runs on its own SFTP channel — a connection can carry several — and
 * cancelling simply ends that channel: ssh2 fails the channel's pending
 * requests, fastXfer closes its local file and calls back, and we reject with
 * TransferCanceledError. If the server refuses an extra channel (MaxSessions),
 * the transfer falls back to streams on the session's shared channel, aborted
 * through stream.pipeline's AbortSignal.
 *
 * Atomicity: a download is written to a transfer-specific part and renamed
 * into place only once complete. An upload goes to a private part beside the
 * target and is renamed over it (posix-rename@openssh.com when offered; else a
 * backup-and-swap that restores the original on failure), after copying the
 * original file's permission bits onto it. A symlinked target is resolved
 * first so the link itself survives. An existing file is never written in
 * place: where no temp file can be made beside it, the upload fails with
 * StagedReplaceError and changes nothing.
 */
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as posix from "path/posix";
import { Transform } from "stream";
import { pipeline } from "stream/promises";

import { logger } from "../../logger.js";

import { TransferCanceledError, type BeforeReplace, type ProgressCallback } from "./base-session.js";
import {
  hashFile,
  hashReadable,
  localResumePartPath,
  PartialNeedsReviewError,
  registerResume,
  remoteResumePartPath,
  type TransferResumeContext,
} from "./transfer-resume.js";

import type { TransferFileStamp } from "@shared/ipc-contract";
import type { SFTPWrapper, Stats } from "ssh2";

export const PART_SUFFIX = ".nexus-part";
/** After ending a cancelled transfer's channel, how long to wait for ssh2 to call back before giving up on it. */
export const CANCEL_SETTLE_MS = 3_000;
const FALLBACK_CHUNK = 32 * 1024;
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_FAILURE = 4;

export type SftpChannel = Pick<
  SFTPWrapper,
  | "fastGet"
  | "fastPut"
  | "lstat"
  | "stat"
  | "realpath"
  | "chmod"
  | "rename"
  | "unlink"
  | "ext_openssh_rename"
  | "end"
  | "createReadStream"
  | "createWriteStream"
>;

export interface TransferChannels {
  /** A fresh SFTP channel for one transfer, or null if the server won't open another one. */
  openDedicated(): Promise<SftpChannel | null>;
  /** The session's long-lived channel: fallback transport, and cleanup after a cancel. */
  shared(): SftpChannel;
}

function call<R = void>(run: (cb: (err?: Error | null, result?: R) => void) => void): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    run((err, result) => (err ? reject(err) : resolve(result as R)));
  });
}

const lstat = (ch: SftpChannel, p: string) => call<Stats>((cb) => ch.lstat(p, cb));
const stat = (ch: SftpChannel, p: string) => call<Stats>((cb) => ch.stat(p, cb));
const realpath = (ch: SftpChannel, p: string) => call<string>((cb) => ch.realpath(p, cb));
const rename = (ch: SftpChannel, from: string, to: string) => call((cb) => ch.rename(from, to, cb));
const unlink = (ch: SftpChannel, p: string) => call((cb) => ch.unlink(p, cb));
const chmod = (ch: SftpChannel, p: string, mode: number) => call((cb) => ch.chmod(p, mode, cb));

function isNoSuchFile(err: unknown): boolean {
  return (err as { code?: unknown })?.code === SFTP_NO_SUCH_FILE;
}

/** Whether an upload to `temp` failed because the server wouldn't create it, not part-way or on this Mac. */
async function tempRefused(channels: TransferChannels, temp: string, err: unknown): Promise<boolean> {
  const code = (err as { code?: unknown })?.code;
  if (code === SFTP_PERMISSION_DENIED) return true;
  // What servers send for everything else, a read-only disk included. A temp file that's there means it broke off later.
  if (code !== SFTP_FAILURE) return false;
  try {
    await lstat(channels.shared(), temp);
    return false;
  } catch (statErr) {
    return isNoSuchFile(statErr);
  }
}

/** What's at `remotePath`, following a symlink (a dangling one counts as itself); null when nothing is. */
export async function sftpStat(channel: SftpChannel, remotePath: string): Promise<TransferFileStamp | null> {
  let st: Stats;
  try {
    st = await stat(channel, remotePath);
  } catch (err) {
    if (!isNoSuchFile(err)) throw err;
    try {
      st = await lstat(channel, remotePath);
    } catch (linkErr) {
      if (isNoSuchFile(linkErr)) return null;
      throw linkErr;
    }
  }
  return { size: st.size, mtime: (st.mtime ?? 0) * 1000, isDir: st.isDirectory() };
}

function endQuietly(channel: SftpChannel | null): void {
  try {
    channel?.end();
  } catch {
    // Already closed.
  }
}

/** fastGet/fastPut on a dedicated channel; abort ends the channel. Always settles; never throws into ssh2's callbacks. */
function fastTransfer(
  kind: "get" | "put",
  channel: SftpChannel,
  src: string,
  dst: string,
  onProgress: ProgressCallback,
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let giveUp: NodeJS.Timeout | null = null;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (giveUp) clearTimeout(giveUp);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(new TransferCanceledError());
      else if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      // Once the server confirms the close, ssh2 fails the channel's pending requests and fastXfer
      // calls back. But fastXfer's own cleanup sometimes sends a CLOSE for the remote handle after
      // the channel has gone, which never gets an answer, so its callback never comes. The channel
      // reporting closed is enough: local file handles are closed by then or right after. Give the
      // normal callback a moment first, and keep the timeout for a server that never answers at all.
      const onClosed = () => setTimeout(() => finish(), 50);
      // Real channels are EventEmitters; the SftpChannel type (and test fakes) needn't be.
      const events = channel as Partial<Pick<NodeJS.EventEmitter, "once">>;
      events.once?.call(channel, "close", onClosed);
      events.once?.call(channel, "end", onClosed);
      endQuietly(channel);
      giveUp = setTimeout(() => finish(), CANCEL_SETTLE_MS);
    };
    if (signal.aborted) return finish();
    signal.addEventListener("abort", onAbort, { once: true });
    const options = {
      step: (transferred: number, _chunk: number, total: number) => {
        if (!signal.aborted) onProgress(transferred, total);
      },
    };
    const done = (err?: Error | null) => finish(err ?? undefined);
    try {
      if (kind === "get") channel.fastGet(src, dst, options, done);
      else channel.fastPut(src, dst, options, done);
    } catch (err) {
      finish(err);
    }
  });
}

/** Stream copy for resumable transfers and the shared-channel fallback; abort goes through pipeline's signal. */
async function streamTransfer(
  kind: "get" | "put",
  channel: SftpChannel,
  src: string,
  dst: string,
  onProgress: ProgressCallback,
  signal: AbortSignal,
  offset = 0,
  exclusive = false,
): Promise<void> {
  if (signal.aborted) throw new TransferCanceledError();
  const total = kind === "get" ? (await stat(channel, src)).size : (await fsp.stat(src)).size;
  let transferred = offset;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      transferred += chunk.length;
      onProgress(transferred, total);
      cb(null, chunk);
    },
  });
  const source =
    kind === "get"
      ? channel.createReadStream(src, { highWaterMark: FALLBACK_CHUNK, ...(offset > 0 && { start: offset }) })
      : fs.createReadStream(src, { highWaterMark: FALLBACK_CHUNK, ...(offset > 0 && { start: offset }) });
  const sink =
    kind === "get"
      ? fs.createWriteStream(dst, {
          ...(offset > 0 ? { flags: "r+", start: offset } : exclusive ? { flags: "wx" } : {}),
        })
      : channel.createWriteStream(dst, {
          ...(offset > 0 ? { flags: "r+", start: offset } : exclusive ? { flags: "wx" } : {}),
        });
  try {
    await pipeline(source, counter, sink, { signal });
  } catch (err) {
    if (signal.aborted) throw new TransferCanceledError();
    throw err;
  }
}

async function withChannel<R>(
  channels: TransferChannels,
  run: (channel: SftpChannel, dedicated: boolean) => Promise<R>,
): Promise<R> {
  const dedicated = await channels.openDedicated();
  try {
    return await run(dedicated ?? channels.shared(), dedicated !== null);
  } finally {
    endQuietly(dedicated);
  }
}

function copy(
  kind: "get" | "put",
  channel: SftpChannel,
  dedicated: boolean,
  src: string,
  dst: string,
  onProgress: ProgressCallback,
  signal: AbortSignal,
  offset = 0,
  sequential = false,
): Promise<void> {
  return dedicated && offset === 0 && !sequential
    ? fastTransfer(kind, channel, src, dst, onProgress, signal)
    : streamTransfer(kind, channel, src, dst, onProgress, signal, offset, sequential);
}

export async function sftpDownload(
  channels: TransferChannels,
  remotePath: string,
  localPath: string,
  onProgress: ProgressCallback,
  signal: AbortSignal,
  beforeReplace?: BeforeReplace,
  resume?: TransferResumeContext,
): Promise<void> {
  if (signal.aborted) throw new TransferCanceledError();
  let part = localPath + PART_SUFFIX;
  let fingerprint: string | null = null;
  try {
    await withChannel(channels, async (channel, dedicated) => {
      const total = resume ? (await stat(channel, remotePath)).size : 0;
      const resumeState = resume
        ? await downloadResume(channel, remotePath, localPath, total, resume, signal)
        : { partPath: localPath + PART_SUFFIX, offset: 0, fingerprint: null };
      part = resumeState.partPath;
      fingerprint = resumeState.fingerprint;
      if (resumeState.offset === 0 || resumeState.offset < total) {
        await copy(
          "get",
          channel,
          dedicated,
          remotePath,
          part,
          onProgress,
          signal,
          resumeState.offset,
          resume !== undefined,
        );
      } else {
        onProgress(total, total);
      }
      return resumeState;
    });
    if (fingerprint && (await hashFile(part, 0, undefined, signal)) !== fingerprint) {
      throw new Error("The staged download did not match the source; nothing was replaced.");
    }
    await beforeReplace?.();
    if (signal.aborted) throw new TransferCanceledError();
    await fsp.rename(part, localPath);
  } catch (err) {
    if (!resume) await fsp.rm(part, { force: true }).catch(() => undefined);
    throw err;
  }
}

interface UploadTarget {
  path: string;
  /** Permission bits of the file being replaced, or null for a new file. */
  mode: number | null;
  existed: boolean;
}

/** Works out what an upload to `remotePath` will replace: follows a symlink to its target, refuses a folder. */
export async function resolveUploadTarget(channel: SftpChannel, remotePath: string): Promise<UploadTarget> {
  let st: Stats;
  try {
    st = await lstat(channel, remotePath);
  } catch (err) {
    if (!isNoSuchFile(err)) logger.warn("sftp", "Couldn't stat upload target; treating it as new", { remotePath, err });
    return { path: remotePath, mode: null, existed: false };
  }
  let target = remotePath;
  if (st.isSymbolicLink()) {
    try {
      target = await realpath(channel, remotePath);
      st = await stat(channel, target);
    } catch {
      // Dangling link: nothing to write through to, so the upload replaces the link.
      return { path: remotePath, mode: null, existed: true };
    }
  }
  if (st.isDirectory()) throw new Error(`${remotePath} is a folder`);
  return { path: target, mode: st.mode & 0o7777, existed: true };
}

/** Moves `temp` over `target`, never leaving the target missing or half-written. */
export async function replaceRemote(
  channel: SftpChannel,
  temp: string,
  target: string,
  existed: boolean,
): Promise<void> {
  try {
    await call((cb) => channel.ext_openssh_rename(temp, target, cb));
    return;
  } catch (err) {
    // ssh2 throws synchronously when the server didn't advertise the extension.
    if (!(err instanceof Error && /does not support/i.test(err.message))) throw err;
  }
  if (!existed) {
    await rename(channel, temp, target);
    return;
  }
  // Plain SFTP rename won't replace an existing file: swap via a backup, restoring it if the swap fails.
  const backup = uploadBackupPath(target);
  await rename(channel, target, backup);
  try {
    await rename(channel, temp, target);
  } catch (err) {
    await rename(channel, backup, target).catch((restoreErr) =>
      logger.error("sftp", "Couldn't restore the original after a failed upload", { target, backup, restoreErr }),
    );
    throw err;
  }
  await unlink(channel, backup).catch((err) => logger.warn("sftp", "Couldn't remove upload backup", { backup, err }));
}

async function localPartSize(filePath: string): Promise<number | null> {
  try {
    const stat = await fsp.lstat(filePath);
    return stat.isFile() ? stat.size : -1;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function remotePartSize(channel: SftpChannel, remotePath: string): Promise<number | null> {
  try {
    const stat = await lstat(channel, remotePath);
    return stat.isFile() ? stat.size : -1;
  } catch (err) {
    if (isNoSuchFile(err)) return null;
    throw err;
  }
}

async function downloadResume(
  channel: SftpChannel,
  remotePath: string,
  localPath: string,
  total: number,
  resume: TransferResumeContext | undefined,
  signal: AbortSignal,
): Promise<{ partPath: string; offset: number; fingerprint: string | null }> {
  if (!resume) return { partPath: localPath + PART_SUFFIX, offset: 0, fingerprint: null };
  const fingerprint = await hashReadable(channel.createReadStream(remotePath), signal);
  const state = await registerResume(resume, fingerprint, "local", (token) => localResumePartPath(localPath, token));
  const partPath = localResumePartPath(localPath, state.token);
  const size = await localPartSize(partPath).catch(() => {
    throw new PartialNeedsReviewError("local", partPath, "The partial could not be inspected.");
  });
  if (size === null) {
    if (state.needsSave) await resume.save(fingerprint, state.token, partPath);
    return { partPath, offset: 0, fingerprint };
  }
  if (state.previouslyRecorded && size > 0 && size <= total) {
    try {
      const [remotePrefix, localPrefix] = await Promise.all([
        hashReadable(channel.createReadStream(remotePath, { start: 0, end: size - 1 }), signal),
        hashFile(partPath, 0, undefined, signal),
      ]);
      if (remotePrefix === localPrefix) return { partPath, offset: size, fingerprint };
    } catch {
      if (signal.aborted) throw new TransferCanceledError();
      throw new PartialNeedsReviewError("local", partPath, "The partial could not be verified.");
    }
  }
  throw new PartialNeedsReviewError("local", partPath, "The existing partial could not be safely resumed.");
}

async function uploadResume(
  channel: SftpChannel,
  localPath: string,
  remotePath: string,
  total: number,
  resume: TransferResumeContext | undefined,
  signal: AbortSignal,
): Promise<{ temp: string | null; offset: number; fingerprint: string | null }> {
  if (!resume) return { temp: null, offset: 0, fingerprint: null };
  const fingerprint = await hashFile(localPath, 0, undefined, signal);
  if (resume.token && !resume.stagedPath) {
    throw new PartialNeedsReviewError(
      "remote",
      remoteResumePartPath(remotePath, resume.token),
      "The original staging location was not recorded and may have been beside a previous symlink target. After review, start a new transfer.",
    );
  }
  if (resume.token && resume.stagedPath && resume.stagedPath !== remoteResumePartPath(remotePath, resume.token)) {
    const oldPath = resume.stagedPath;
    const oldSize = await remotePartSize(channel, oldPath).catch(() => {
      throw new PartialNeedsReviewError("remote", oldPath, "The original staging location could not be inspected.");
    });
    if (oldSize !== null) throw new PartialNeedsReviewError("remote", oldPath, "The staging location changed.");
    resume = { ...resume, stagedPath: undefined };
  }
  const state = await registerResume(resume, fingerprint, "remote", (token) => remoteResumePartPath(remotePath, token));
  const temp = remoteResumePartPath(remotePath, state.token);
  const size = await remotePartSize(channel, temp).catch(() => {
    throw new PartialNeedsReviewError("remote", temp, "The partial could not be inspected.");
  });
  if (size === null) {
    if (state.needsSave) await resume.save(fingerprint, state.token, temp);
    return { temp, offset: 0, fingerprint };
  }
  if (state.previouslyRecorded && size > 0 && size <= total) {
    try {
      const [sourcePrefix, remotePrefix] = await Promise.all([
        hashFile(localPath, 0, size - 1, signal),
        hashReadable(channel.createReadStream(temp), signal),
      ]);
      if (sourcePrefix === remotePrefix) return { temp, offset: size, fingerprint };
    } catch {
      if (signal.aborted) throw new TransferCanceledError();
      throw new PartialNeedsReviewError("remote", temp, "The partial could not be verified.");
    }
  }
  throw new PartialNeedsReviewError("remote", temp, "The existing partial could not be safely resumed.");
}

/** ".<name>.<random>.nexus-part" beside the target: hidden, and unique so two uploads to one file can't collide. */
export function uploadTempPath(target: string): string {
  return posix.join(
    posix.dirname(target),
    `.${posix.basename(target)}.${randomBytes(4).toString("hex")}${PART_SUFFIX}`,
  );
}

/** Where the original goes during a backup-and-swap replace. */
export function uploadBackupPath(target: string): string {
  return posix.join(posix.dirname(target), `.${posix.basename(target)}.${randomBytes(4).toString("hex")}.nexus-backup`);
}

/** An upload or save that couldn't be staged beside its target. Worded for the user; avoids "permission denied", which gets reworded. */
export class StagedReplaceError extends Error {
  constructor(target: string) {
    super(
      `“${posix.basename(target)}” wasn't replaced, and the server's copy is unchanged. The server wouldn't create a temporary ` +
        `file in ${posix.dirname(target)}, which replacing it safely needs: writing straight over the file could leave it cut ` +
        `off. Get write access to that folder, or put your version somewhere else.`,
    );
    this.name = "StagedReplaceError";
  }
}

export async function sftpUpload(
  channels: TransferChannels,
  localPath: string,
  remotePath: string,
  onProgress: ProgressCallback,
  signal: AbortSignal,
  beforeReplace?: BeforeReplace,
  resume?: TransferResumeContext,
): Promise<void> {
  if (signal.aborted) throw new TransferCanceledError();
  const state: { temp: string | null } = { temp: null };
  try {
    await withChannel(channels, async (channel, dedicated) => {
      const target = await resolveUploadTarget(channel, remotePath);
      const resumeState = await uploadResume(
        channel,
        localPath,
        target.path,
        (await fsp.stat(localPath)).size,
        resume,
        signal,
      );
      const temp = resumeState.temp ?? uploadTempPath(target.path);
      state.temp = temp;
      const total = (await fsp.stat(localPath)).size;
      if (resumeState.offset === 0 || resumeState.offset < total) {
        try {
          await copy(
            "put",
            channel,
            dedicated,
            localPath,
            temp,
            onProgress,
            signal,
            resumeState.offset,
            resume !== undefined,
          );
        } catch (err) {
          // A writable file in a folder we can't create files in (e.g. a group-writable config under
          // /etc). Writing it in place would truncate it first, so say why it can't be replaced instead.
          if (!target.existed || signal.aborted || !(await tempRefused(channels, temp, err))) throw err;
          logger.warn("sftp", "Can't create a temp file beside the target; leaving it alone", { remotePath, err });
          throw new StagedReplaceError(target.path);
        }
      } else {
        onProgress(resumeState.offset, total);
      }
      if (
        resumeState.fingerprint &&
        (await hashReadable(channel.createReadStream(temp), signal)) !== resumeState.fingerprint
      ) {
        throw new Error("The staged upload did not match the source; nothing was replaced.");
      }
      if (signal.aborted) throw new TransferCanceledError();
      if (target.mode !== null) {
        await chmod(channel, temp, target.mode).catch((err) =>
          logger.warn("sftp", "Couldn't copy permissions onto the uploaded file", { remotePath, err }),
        );
      }
      // Last, so as little as possible can happen between the check and the rename.
      await beforeReplace?.();
      if (signal.aborted) throw new TransferCanceledError();
      await replaceRemote(channel, temp, target.path, target.existed);
      state.temp = null;
    });
  } catch (err) {
    if (state.temp && !resume) {
      // The transfer channel may be gone (cancel ends it), so clean up over the shared one.
      const leftover = state.temp;
      await Promise.resolve()
        .then(() => unlink(channels.shared(), leftover))
        .catch(() => undefined);
    }
    throw err;
  }
}
