/**
 * Moves VNC bytes between noVNC (renderer) and the server stream (main).
 * Each channel belongs to the window that opened it, and its data goes only
 * there — not broadcast like emitToRenderer, since a framebuffer can be many
 * megabytes a second.
 *
 * Backpressure: bytes sent but not yet acknowledged by the renderer
 * (vnc:ack, sent once noVNC has consumed them) are counted, and the server
 * stream is paused above VNC_HIGH_WATERMARK, so a busy desktop on a fast link
 * can't queue unbounded IPC messages faster than noVNC decodes them. Hidden
 * viewers keep draining (noVNC has no cheap "stop rendering" switch), so they
 * still keep up; this only bounds the backlog.
 */
import { randomUUID } from "crypto";

import { logger } from "../logger.js";

import { emitToOwner } from "./ipc-emitter.js";
import { sessionManager } from "./session-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import { FlowController, VNC_HIGH_WATERMARK, VNC_LOW_WATERMARK } from "../../renderer/shared/flow-control.js";
import type { VncClosedEvent, VncDataEvent } from "@shared/ipc-contract";
import type { WebContents } from "electron";
import type { Duplex } from "stream";

interface Channel {
  stream: Duplex;
  owner: WebContents;
  flow: FlowController;
}

export class VncBridge {
  private channels = new Map<string, Channel>();

  async open(sessionId: string, owner: WebContents): Promise<string> {
    const stream = await sessionManager.getVnc(sessionId).openStream(owner);
    const channelId = randomUUID();
    const flow = new FlowController(VNC_HIGH_WATERMARK, VNC_LOW_WATERMARK);
    this.channels.set(channelId, { stream, owner, flow });

    stream.on("data", (chunk: Buffer) => {
      if (!emitToOwner(owner, IPC.vnc.data, { channelId, data: chunk } satisfies VncDataEvent)) return;
      if (flow.sent(chunk.byteLength) === "pause") stream.pause();
    });
    let error: string | undefined;
    stream.on("error", (err: Error) => (error = err.message));
    const onOwnerGone = () => this.close(channelId);
    stream.on("close", () => {
      this.channels.delete(channelId);
      emitToOwner(owner, IPC.vnc.closed, { channelId, error } satisfies VncClosedEvent);
      if (!owner.isDestroyed()) owner.removeListener("destroyed", onOwnerGone);
    });
    // The window going away (closed, reloaded) ends its viewers.
    owner.once("destroyed", onOwnerGone);

    logger.info("vnc", "Opened VNC channel", { sessionId, channelId });
    return channelId;
  }

  send(channelId: string, data: Uint8Array): void {
    this.channels.get(channelId)?.stream.write(data);
  }

  /** The renderer consumed `bytes` of this channel's data. */
  ack(channelId: string, bytes: number): void {
    const channel = this.channels.get(channelId);
    if (channel && channel.flow.acked(bytes) === "resume") channel.stream.resume();
  }

  close(channelId: string): void {
    this.channels.get(channelId)?.stream.destroy();
    this.channels.delete(channelId);
  }
}

export const vncBridge = new VncBridge();
