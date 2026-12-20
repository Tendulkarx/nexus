/**
 * Port-forward rule drafts (the Tunnels form) and how rules read: pure, so
 * they're unit tested. Used for both live forwards (portForward:start) and
 * rules saved per connection (portForward:saveRule).
 */
import type { PortForwardStartRequest, PortForwardType, SavedForwardRule } from "@shared/ipc-contract";

export interface ForwardDraft {
  type: PortForwardType;
  srcHost: string;
  srcPort: string;
  dstHost: string;
  dstPort: string;
  label: string;
  autoStart: boolean;
}

export const EMPTY_DRAFT: ForwardDraft = {
  type: "local",
  srcHost: "127.0.0.1",
  srcPort: "",
  dstHost: "",
  dstPort: "",
  label: "",
  autoStart: true,
};

export const FORWARD_TYPE_LABEL: Record<PortForwardType, string> = {
  local: "Local (-L)",
  remote: "Remote (-R)",
  dynamic: "SOCKS (-D)",
};

/** Dynamic (SOCKS) forwards only listen; the client picks each destination. */
export function needsDestination(type: PortForwardType): boolean {
  return type !== "dynamic";
}

export interface ForwardDraftErrors {
  srcPort?: string;
  dstHost?: string;
  dstPort?: string;
}

function portProblem(text: string, what: string): string | undefined {
  const t = text.trim();
  if (!t) return `Enter the ${what} port`;
  if (!/^\d+$/.test(t)) return "Port must be a number";
  const n = Number(t);
  if (n < 1 || n > 65535) return "Port must be 1–65535";
  return undefined;
}

export function validateForwardDraft(draft: ForwardDraft): ForwardDraftErrors {
  const errors: ForwardDraftErrors = {};
  const src = portProblem(draft.srcPort, draft.type === "remote" ? "server" : "local");
  if (src) errors.srcPort = src;
  if (needsDestination(draft.type)) {
    if (!draft.dstHost.trim()) errors.dstHost = "Enter where to forward to";
    else if (/\s/.test(draft.dstHost.trim())) errors.dstHost = "Host names can't contain spaces";
    const dst = portProblem(draft.dstPort, "destination");
    if (dst) errors.dstPort = dst;
  }
  return errors;
}

export function draftIsValid(draft: ForwardDraft): boolean {
  return Object.keys(validateForwardDraft(draft)).length === 0;
}

/** What portForward:start receives. Call only for a valid draft. */
export function toStartRequest(sessionId: string, draft: ForwardDraft): PortForwardStartRequest {
  const base = {
    sessionId,
    type: draft.type,
    srcHost: draft.srcHost.trim() || "127.0.0.1",
    srcPort: Number(draft.srcPort),
  };
  return needsDestination(draft.type)
    ? { ...base, dstHost: draft.dstHost.trim(), dstPort: Number(draft.dstPort) }
    : base;
}

/** What portForward:saveRule receives; `id` "" creates a new rule. Call only for a valid draft. */
export function toSavedRule(profileId: string, draft: ForwardDraft, id = ""): SavedForwardRule {
  const dest = needsDestination(draft.type);
  return {
    id,
    profileId,
    type: draft.type,
    srcHost: draft.srcHost.trim() || "127.0.0.1",
    srcPort: Number(draft.srcPort),
    dstHost: dest ? draft.dstHost.trim() : null,
    dstPort: dest ? Number(draft.dstPort) : null,
    autoStart: draft.autoStart,
    label: draft.label.trim() || null,
  };
}

/** A saved rule back into the form, for editing. */
export function draftFromSaved(rule: SavedForwardRule): ForwardDraft {
  return {
    type: rule.type,
    srcHost: rule.srcHost,
    srcPort: String(rule.srcPort),
    dstHost: rule.dstHost ?? "",
    dstPort: rule.dstPort != null ? String(rule.dstPort) : "",
    label: rule.label ?? "",
    autoStart: rule.autoStart,
  };
}

/** "127.0.0.1:8080 → db.internal:5432", or "SOCKS on 127.0.0.1:1080". */
export function describeForward(rule: {
  type: PortForwardType;
  srcHost: string;
  srcPort: number;
  dstHost?: string | null;
  dstPort?: number | null;
}): string {
  const src = `${rule.srcHost || "127.0.0.1"}:${rule.srcPort}`;
  if (rule.type === "dynamic") return `SOCKS on ${src}`;
  return `${src} → ${rule.dstHost ?? "?"}:${rule.dstPort ?? "?"}`;
}

/** Whether a live forward is the same tunnel as a saved rule (so "Start now" isn't offered twice). */
export function isSameForward(
  live: { type: PortForwardType; srcHost: string; srcPort: number; dstHost?: string | null; dstPort?: number | null },
  saved: SavedForwardRule,
): boolean {
  return (
    live.type === saved.type &&
    live.srcPort === saved.srcPort &&
    (live.srcHost || "127.0.0.1") === (saved.srcHost || "127.0.0.1") &&
    (live.type === "dynamic" || (live.dstHost === saved.dstHost && live.dstPort === saved.dstPort))
  );
}
