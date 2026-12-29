/**
 * A live connection to a remote host. Concrete implementations wrap SFTP/SSH
 * (SshSession) or FTP/FTPS (FtpSession).
 */
import type { DirListing, SessionInfo, TransferFileStamp } from "@shared/ipc-contract";

import type { TransferResumeContext } from "./transfer-resume.js";
export type { TransferResumeContext } from "./transfer-resume.js";

export type ProgressCallback = (transferred: number, total: number) => void;

/**
 * Run once the data has arrived, right before it replaces the destination. Throwing stops the
 * transfer there: the destination is left alone. "absent" means nothing was there, so if the server
 * then says otherwise, what it has must not be moved aside. A resumable staging file stays available.
 */
export type BeforeReplace = () => Promise<"absent" | void>;

/** Reads the server's files while a putFile holds the session, which its own readFile/download could wait on forever. */
export interface RemoteReader {
  readFile(remotePath: string, maxBytes: number): Promise<Buffer>;
  /** Copies the whole file to `localPath`. */
  fetch(remotePath: string, localPath: string): Promise<void>;
}

/** BeforeReplace for putFile, which also needs to look at the contents. */
export type BeforeSave = (remote: RemoteReader) => Promise<void>;

/** Thrown by a transfer when its AbortSignal fires — surfaced as "canceled". */
export class TransferCanceledError extends Error {
  constructor() {
    super("__transfer_canceled__");
    this.name = "TransferCanceledError";
  }
}

export abstract class BaseSession {
  abstract readonly info: SessionInfo;

  abstract list(remotePath: string): Promise<DirListing>;
  abstract mkdir(remotePath: string): Promise<void>;
  abstract rename(from: string, to: string): Promise<void>;
  abstract delete(remotePath: string, isDir: boolean): Promise<void>;

  /**
   * The file (following a symlink) or folder at `remotePath`, or null when nothing is there. Throws when the
   * server won't say, which is not the same as absent.
   */
  abstract stat(remotePath: string): Promise<TransferFileStamp | null>;

  abstract upload(
    localPath: string,
    remotePath: string,
    onProgress: ProgressCallback,
    signal: AbortSignal,
    beforeReplace?: BeforeReplace,
    resume?: TransferResumeContext,
  ): Promise<void>;

  abstract download(
    remotePath: string,
    localPath: string,
    onProgress: ProgressCallback,
    signal: AbortSignal,
    beforeReplace?: BeforeReplace,
    resume?: TransferResumeContext,
  ): Promise<void>;

  /** Reads up to maxBytes of a remote file into memory (for preview/edit). */
  abstract readFile(remotePath: string, maxBytes: number): Promise<Buffer>;

  /** Uploads a local file to a remote path without transfer-queue progress. */
  abstract putFile(localPath: string, remotePath: string, beforeSave?: BeforeSave): Promise<void>;

  abstract close(): Promise<void>;
}
