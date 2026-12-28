import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ipc } from "@renderer/lib/ipc";
import { cn } from "@renderer/lib/cn";

/**
 * A per-profile TCP reachability probe. It starts only once the app has had
 * an idle moment after startup and the dot is actually on screen, so a long
 * connection list doesn't fire a probe per card at launch (main also pools
 * them, see main/services/reachability.ts).
 */
export function useReachability(host: string, port: number, enabled = true) {
  return useQuery({
    queryKey: ["reachability", host, port],
    queryFn: () => ipc.connections.checkReachability({ host, port }),
    enabled,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

// ── "Visible and idle" gate ─────────────────────────────────────────────────

let idle = false;
const idleWaiters = new Set<() => void>();
let idleRequested = false;

function onAppIdle(cb: () => void): () => void {
  if (idle) {
    cb();
    return () => {};
  }
  idleWaiters.add(cb);
  if (!idleRequested) {
    idleRequested = true;
    const done = () => {
      idle = true;
      for (const w of idleWaiters) w();
      idleWaiters.clear();
    };
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(done, { timeout: 2000 });
    else setTimeout(done, 500);
  }
  return () => idleWaiters.delete(cb);
}

/** One IntersectionObserver for every dot. */
const visibilityCallbacks = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | null = null;

function observe(el: Element, cb: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb(true);
    return () => {};
  }
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) visibilityCallbacks.get(e.target)?.(e.isIntersecting);
  });
  visibilityCallbacks.set(el, cb);
  observer.observe(el);
  return () => {
    observer?.unobserve(el);
    visibilityCallbacks.delete(el);
  };
}

/** True once `ref`'s element has been on screen after the app went idle; stays true after that. */
function useSeenWhenIdle(ref: React.RefObject<Element | null>): boolean {
  const [seen, setSeen] = React.useState(false);
  React.useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    let visible = false;
    let ready = false;
    const check = () => {
      if (visible && ready) setSeen(true);
    };
    const stopObserving = observe(el, (v) => {
      visible = v;
      check();
    });
    const stopWaiting = onAppIdle(() => {
      ready = true;
      check();
    });
    return () => {
      stopObserving();
      stopWaiting();
    };
  }, [ref, seen]);
  return seen;
}

const DOT_COLOR = {
  reachable: "bg-support-green",
  unreachable: "bg-support-red",
  unknown: "bg-tertiary/40",
} as const;

const DOT_LABEL = {
  reachable: "Port reachable",
  unreachable: "Port check failed",
  unknown: "Port not checked",
} as const;

interface ReachabilityStatusProps {
  host: string;
  port: number;
  className?: string;
}

export function ReachabilityStatus({ host, port, className }: ReachabilityStatusProps) {
  const ref = React.useRef<HTMLSpanElement>(null);
  const seen = useSeenWhenIdle(ref);
  const { data } = useReachability(host, port, seen);
  const status = data === undefined ? "unknown" : data.reachable ? "reachable" : "unreachable";
  return (
    <span
      ref={ref}
      className={cn("inline-flex items-center gap-1.5 min-w-0", className)}
      title="Last direct TCP port check; a failed check does not necessarily mean the connection will fail."
    >
      <span className={cn("size-2 rounded-full shrink-0", DOT_COLOR[status])} aria-hidden="true" />
      <span className="truncate">{DOT_LABEL[status]}</span>
    </span>
  );
}

/** Relative "last connected" label, matching this repo's plain Date-based formatting (no date library). */
export function formatLastConnected(lastConnectedAt?: number | null): string {
  if (!lastConnectedAt) return "Never";
  const minutes = Math.floor((Date.now() - lastConnectedAt) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(lastConnectedAt).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}
