/**
 * Flow-control accounting shared by main (which counts what it sent) and the
 * renderer (which acknowledges what it has consumed). Pure and timer-free
 * apart from the injectable scheduler, so both halves are unit-tested.
 *
 * Terminal output: main sends a chunk, adds its length to the unacknowledged
 * count, and pauses the source channel above the high watermark. The renderer
 * acks once xterm has parsed the chunk (term.write callback), in batches; main
 * resumes the channel once the count falls below the low watermark. VNC uses
 * the same accounting with bytes instead of string length.
 */

/** Terminal: pause the shell channel above ~1 MB of unparsed output. */
export const TERMINAL_HIGH_WATERMARK = 1024 * 1024;
/** Terminal: resume once the renderer is within ~256 KB of caught up. */
export const TERMINAL_LOW_WATERMARK = 256 * 1024;
/** Terminal: the renderer acks at least this often (or when it goes idle). */
export const TERMINAL_ACK_BATCH = 64 * 1024;

/** VNC: framebuffer updates are bursty and large; pause the TCP socket above 8 MB unconsumed. */
export const VNC_HIGH_WATERMARK = 8 * 1024 * 1024;
export const VNC_LOW_WATERMARK = 2 * 1024 * 1024;
export const VNC_ACK_BATCH = 512 * 1024;

export type FlowSignal = "pause" | "resume" | null;

/** Counts units sent but not yet acknowledged and says when to pause or resume the source. */
export class FlowController {
  private unacked = 0;
  private paused = false;

  constructor(
    private readonly high: number,
    private readonly low: number,
  ) {
    if (low > high) throw new Error("FlowController: low watermark above high watermark");
  }

  get pending(): number {
    return this.unacked;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** Record `n` units sent. Returns "pause" the first time the count crosses the high watermark. */
  sent(n: number): FlowSignal {
    if (n > 0) this.unacked += n;
    if (!this.paused && this.unacked > this.high) {
      this.paused = true;
      return "pause";
    }
    return null;
  }

  /** Record `n` units acknowledged. Returns "resume" once a paused source drops below the low watermark. */
  acked(n: number): FlowSignal {
    if (!(n > 0)) return null;
    this.unacked = Math.max(0, this.unacked - n);
    if (this.paused && this.unacked < this.low) {
      this.paused = false;
      return "resume";
    }
    return null;
  }
}

type Schedule = (fn: () => void) => () => void;

const defaultSchedule: Schedule = (fn) => {
  const t = setTimeout(fn, 0);
  return () => clearTimeout(t);
};

/**
 * Renderer side: collects acknowledged sizes and reports them in batches —
 * immediately once `threshold` is reached, otherwise on the next idle tick,
 * so a quiet terminal never leaves main thinking it's behind.
 */
export class AckBatcher {
  private pending = 0;
  private cancelScheduled: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly threshold: number,
    private readonly report: (n: number) => void,
    private readonly schedule: Schedule = defaultSchedule,
  ) {}

  add(n: number): void {
    if (this.disposed || !(n > 0)) return;
    this.pending += n;
    if (this.pending >= this.threshold) {
      this.flush();
      return;
    }
    if (!this.cancelScheduled)
      this.cancelScheduled = this.schedule(() => {
        this.cancelScheduled = null;
        this.flush();
      });
  }

  flush(): void {
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    if (this.pending === 0 || this.disposed) return;
    const n = this.pending;
    this.pending = 0;
    this.report(n);
  }

  dispose(): void {
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    this.disposed = true;
    this.pending = 0;
  }
}
