import { spawn, type ChildProcess } from "child_process";
import type { WebContents } from "electron";
import type { ClientChannel } from "ssh2";

import { emitToOwner } from "../ipc-emitter.js";
import { sessionManager } from "../session-manager.js";
import { IPC } from "../../../renderer/shared/ipc-contract.js";
import type { LogDoneEvent, LogStartResult, LogTarget } from "@shared/ipc-contract";

interface LogJob {
  owner: WebContents;
  sessionId?: string;
  canceled: boolean;
  local?: ChildProcess;
  remote?: ClientChannel;
  cleanup: () => void;
}

export function quotePosixShellArg(value: string): string {
  if (!value.length) return "''";
  const replacement = "'" + '"' + "'" + '"' + "'";
  return `'${value.replace(/'/g, replacement)}'`;
}

export function validateLogPath(path: string): string {
  if (!path.trim()) throw new Error("Choose a log file.");
  if (path.includes("\0") || /[\r\n]/.test(path)) {
    throw new Error("Log paths cannot contain line breaks or NUL characters.");
  }
  return path;
}

export class RemoteLogService {
  private readonly jobs = new Map<string, LogJob>();

  async start(target: LogTarget, requestedPath: string, followId: string, owner: WebContents): Promise<LogStartResult> {
    const path = validateLogPath(requestedPath);
    if (!/^[\w-]{1,100}$/.test(followId)) throw new Error("Invalid log follower ID.");
    if (this.jobs.has(followId)) throw new Error("A log follower with this ID is already running.");
    if (owner.isDestroyed()) throw new Error("The window has closed.");

    const onGone = () => {
      if (this.jobs.get(followId) === job) this.cancel(followId);
    };
    const onNavigate = (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
      if (details?.isMainFrame && !details.isSameDocument) onGone();
    };
    const job: LogJob = {
      owner,
      sessionId: target.kind === "session" ? target.sessionId : undefined,
      canceled: false,
      cleanup: () => {
        owner.removeListener("destroyed", onGone);
        owner.removeListener("render-process-gone", onGone);
        owner.removeListener("did-start-navigation", onNavigate);
      },
    };
    this.jobs.set(followId, job);
    owner.once("destroyed", onGone);
    owner.on("render-process-gone", onGone);
    owner.on("did-start-navigation", onNavigate);

    try {
      if (target.kind === "local") {
        const child = spawn("/usr/bin/tail", ["-n", "200", "-F", "--", path], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        job.local = child;
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (!job.canceled) emitToOwner(owner, IPC.tools.logData, { followId, chunk });
        });
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-16_384);
        });
        child.on("error", (error) => this.finish(followId, job, false, error.message));
        child.on("close", (code) => {
          if (job.canceled) this.finish(followId, job, true);
          else this.finish(followId, job, false, stderr.trim() || (code ? `tail exited with code ${code}` : undefined));
        });
        return { followId, where: "this Mac", path };
      }

      const session = sessionManager.getSsh(target.sessionId);
      if (session.info.protocol !== "ssh" && session.info.protocol !== "sftp") {
        throw new Error("Remote log following is supported only by SSH and SFTP sessions.");
      }
      const stream = await session.execStream(`tail -n 200 -F -- ${quotePosixShellArg(path)}`);
      if (job.canceled) {
        stream.close();
        throw new Error("Remote log stopped because the connection changed.");
      }
      job.remote = stream;
      let stderr = "";
      stream.setEncoding("utf8");
      stream.stderr.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (!job.canceled) emitToOwner(owner, IPC.tools.logData, { followId, chunk });
      });
      stream.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-16_384);
      });
      stream.on("close", () => {
        if (job.canceled) this.finish(followId, job, true);
        else this.finish(followId, job, false, stderr.trim() || "The remote log command ended.");
      });
      stream.on("error", (error: Error) => this.finish(followId, job, false, error.message));
      return { followId, where: `${session.info.username}@${session.info.host}`, path };
    } catch (error) {
      this.forget(followId, job);
      throw error;
    }
  }

  pause(followId: string, paused: boolean, ownerId: number): void {
    const job = this.jobs.get(followId);
    if (!job || job.owner.id !== ownerId) return;
    if (job.local?.stdout) {
      if (paused) job.local.stdout.pause();
      else job.local.stdout.resume();
    }
    if (job.remote) {
      if (paused) job.remote.pause();
      else job.remote.resume();
    }
  }

  cancel(followId: string, ownerId?: number): void {
    const job = this.jobs.get(followId);
    if (!job || (ownerId !== undefined && job.owner.id !== ownerId)) return;
    job.canceled = true;
    job.local?.kill("SIGTERM");
    job.remote?.close();
    this.finish(followId, job, true);
  }

  cancelForSession(sessionId: string): void {
    for (const [followId, job] of this.jobs) {
      if (job.sessionId === sessionId) this.cancel(followId);
    }
  }

  cancelAll(): void {
    for (const followId of [...this.jobs.keys()]) this.cancel(followId);
  }

  private forget(followId: string, expected: LogJob): LogJob | undefined {
    const job = this.jobs.get(followId);
    if (job !== expected) return undefined;
    this.jobs.delete(followId);
    job.cleanup();
    return job;
  }

  private finish(followId: string, expected: LogJob, canceled: boolean, error?: string): void {
    const job = this.forget(followId, expected);
    if (job) emitToOwner(job.owner, IPC.tools.logDone, { followId, canceled, error } satisfies LogDoneEvent);
  }
}

export const remoteLogService = new RemoteLogService();
