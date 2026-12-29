import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as posix from "path/posix";
import { Writable, type Readable } from "stream";

import { TransferConflictError } from "../transfer-checks.js";
import { TransferCanceledError } from "./base-session.js";

import type { TransferFileStamp } from "@shared/ipc-contract";

export interface TransferResumeContext {
  transferId: string;
  fingerprint?: string;
  token?: string;
  stagedPath?: string;
  sourceStamp: TransferFileStamp | null;
  destinationStamp: TransferFileStamp | null;
  save: (fingerprint: string, token: string, stagedPath: string) => Promise<void>;
}

export interface ResumeState {
  fingerprint: string;
  token: string;
  previouslyRecorded: boolean;
  needsSave: boolean;
}

export class PartialNeedsReviewError extends Error {
  constructor(side: "local" | "remote", filePath: string, reason: string) {
    super(
      `Partial needs review (${side}): ${filePath}\n${reason} Inspect the path and, if appropriate, move or remove it after review.`,
    );
    this.name = "PartialNeedsReviewError";
  }
}

export async function hashReadable(readable: Readable, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const closed = new Promise<void>((resolve) => readable.once("close", resolve));
  const abort = () => readable.destroy(new TransferCanceledError());
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of readable) hash.update(chunk);
    if (!readable.closed) await closed;
    return hash.digest("hex");
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export async function hashToWritable(transfer: (sink: Writable) => Promise<unknown>, limit?: number): Promise<string> {
  const hash = createHash("sha256");
  let hashed = 0;
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const available = limit === undefined ? data.length : Math.max(0, limit - hashed);
      if (available > 0) hash.update(data.subarray(0, available));
      hashed += data.length;
      callback();
    },
  });
  await transfer(sink);
  return hash.digest("hex");
}

export function hashFile(filePath: string, start = 0, end?: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  if (end !== undefined && end < start) return Promise.resolve(hash.digest("hex"));
  const stream = fs.createReadStream(filePath, {
    ...(start > 0 && { start }),
    ...(end !== undefined && { end }),
  });
  return new Promise((resolve, reject) => {
    const abort = () => stream.destroy(new TransferCanceledError());
    const cleanup = () => signal?.removeEventListener("abort", abort);
    if (!signal?.aborted) signal?.addEventListener("abort", abort, { once: true });
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.on("error", (err) => {
      cleanup();
      reject(err);
    });
    stream.on("end", () => {
      cleanup();
      resolve(hash.digest("hex"));
    });
    if (signal?.aborted) abort();
  });
}

export async function registerResume(
  context: TransferResumeContext,
  currentFingerprint: string,
  side: "local" | "remote",
  pathForToken: (token: string) => string,
): Promise<ResumeState> {
  if (context.fingerprint && context.fingerprint !== currentFingerprint) {
    throw new TransferConflictError({
      reason: "source-changed",
      source: context.sourceStamp,
      destination: context.destinationStamp,
    });
  }
  if (context.token && context.stagedPath && context.stagedPath !== pathForToken(context.token)) {
    throw new PartialNeedsReviewError(side, context.stagedPath, "The staging location changed.");
  }
  if (context.fingerprint && context.token) {
    if (!context.stagedPath) await context.save(context.fingerprint, context.token, pathForToken(context.token));
    return { fingerprint: context.fingerprint, token: context.token, previouslyRecorded: true, needsSave: false };
  }
  if (context.token)
    return { fingerprint: currentFingerprint, token: context.token, previouslyRecorded: false, needsSave: true };
  const token = randomUUID();
  await context.save(currentFingerprint, token, pathForToken(token));
  return { fingerprint: currentFingerprint, token, previouslyRecorded: false, needsSave: false };
}

export function localResumePartPath(localPath: string, token: string): string {
  return path.join(path.dirname(localPath), `.${path.basename(localPath)}.${token}.nexus-part`);
}

export function remoteResumePartPath(remotePath: string, token: string): string {
  return posix.join(posix.dirname(remotePath), `.${posix.basename(remotePath)}.${token}.nexus-part`);
}
