/**
 * A WebSocket-shaped object for noVNC (its Websock.attach() accepts any
 * "raw channel" with send, close, binaryType, the on- handlers, protocol and readyState) that
 * carries bytes over IPC to the TCP stream main opens (vnc:open). No
 * websockify proxy needed, and jump hosts work because main owns the socket.
 *
 * The server speaks first (its RFB version) the instant TCP connects, so data
 * can arrive before vnc:open has told us our channelId. Events for unknown
 * channels are held until the id is known, then replayed or dropped.
 *
 * All viewers in a window share one vnc:data and one vnc:closed listener,
 * routed by channelId. Consumed bytes are acknowledged (vnc:ack) in batches;
 * main pauses the server socket while too many are outstanding.
 */
import { ipc } from "@renderer/lib/ipc";
import { createKeyedDispatcher } from "@renderer/lib/keyed-dispatch";
import { AckBatcher, VNC_ACK_BATCH } from "@shared/flow-control";
import type { VncClosedEvent, VncDataEvent } from "@shared/ipc-contract";

type ReadyState = "connecting" | "open" | "closing" | "closed";

const dataEvents = createKeyedDispatcher<VncDataEvent>((l) => ipc.vnc.onData(l), (e) => e.channelId);
const closedEvents = createKeyedDispatcher<VncClosedEvent>((l) => ipc.vnc.onClosed(l), (e) => e.channelId);

/** The event's bytes as an ArrayBuffer, copying only when the view doesn't cover its whole buffer. */
export function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = view;
  if (byteOffset === 0 && byteLength === buffer.byteLength) return buffer as ArrayBuffer;
  return buffer.slice(byteOffset, byteOffset + byteLength) as ArrayBuffer;
}

export class VncChannel {
  // Properties noVNC checks for by name; it sets binaryType and the handlers itself.
  binaryType = "arraybuffer";
  protocol = "";
  readyState: ReadyState = "connecting";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  /** Why the connection failed, for the pane to show. */
  error: string | null = null;
  /** Bytes received from the server so far, for the pane's data-rate readout. */
  bytesReceived = 0;
  private channelId: string | null = null;
  private early: (VncDataEvent | VncClosedEvent)[] = [];
  private unsubscribe: (() => void)[] = [];
  private acks: AckBatcher | null = null;

  constructor(sessionId: string) {
    const hold = (e: VncDataEvent | VncClosedEvent) => {
      if (this.readyState === "connecting") this.early.push(e);
    };
    this.unsubscribe.push(dataEvents.onUnrouted(hold), closedEvents.onUnrouted(hold));
    void this.open(sessionId);
  }

  private async open(sessionId: string) {
    try {
      const { channelId } = await ipc.vnc.open({ sessionId });
      if (this.readyState === "closed") {
        // Closed by the pane while connecting.
        void ipc.vnc.close({ channelId }).catch(() => {});
        return;
      }
      this.channelId = channelId;
      for (const off of this.unsubscribe) off();
      this.acks = new AckBatcher(VNC_ACK_BATCH, (bytes) => ipc.vnc.ack({ channelId, bytes }));
      this.unsubscribe = [
        dataEvents.register(channelId, (e) => this.route(e)),
        closedEvents.register(channelId, (e) => this.route(e)),
      ];
      this.readyState = "open";
      this.onopen?.(new Event("open"));
      const early = this.early;
      this.early = [];
      for (const e of early) if (e.channelId === channelId) this.route(e);
    } catch (err) {
      this.fail(
        err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
          : String(err),
      );
    }
  }

  private route(e: VncDataEvent | VncClosedEvent) {
    if (this.readyState === "closed") return;
    if ("data" in e) {
      const bytes = e.data.byteLength;
      this.bytesReceived += bytes;
      // noVNC copies into its receive queue and processes it synchronously, so once this returns it's consumed.
      this.onmessage?.({ data: toArrayBuffer(e.data) });
      this.acks?.add(bytes);
    } else if (e.error) {
      this.fail(e.error);
    } else {
      this.finish(true, "");
    }
  }

  send(data: ArrayBuffer | Uint8Array) {
    if (this.readyState !== "open" || !this.channelId) return;
    // IPC copies synchronously, so noVNC's reused send buffer is safe to pass as-is.
    ipc.vnc.send({ channelId: this.channelId, data: data instanceof Uint8Array ? data : new Uint8Array(data) });
  }

  close() {
    if (this.readyState === "closed" || this.readyState === "closing") return;
    if (this.channelId) void ipc.vnc.close({ channelId: this.channelId }).catch(() => {});
    this.finish(true, "");
  }

  private fail(message: string) {
    this.error = message;
    this.onerror?.(new Event("error"));
    this.finish(false, message);
  }

  private finish(wasClean: boolean, reason: string) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.acks?.dispose();
    this.acks = null;
    this.early = [];
    this.onclose?.({ code: wasClean ? 1000 : 1006, reason, wasClean });
  }
}
