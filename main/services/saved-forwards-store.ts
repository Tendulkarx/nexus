/**
 * Saved port-forward rules ("tunnels") per connection profile, in
 * saved-forwards.json under userData. Rules marked autoStart are started by
 * autoStartSavedForwards() once a session for their profile connects; they
 * are deleted with their profile (handlers/connections.ts).
 */
import { randomUUID } from "crypto";

import { logger } from "../logger.js";

import { isValidHost } from "./connection-input.js";
import { DataStore } from "./data-store.js";

import type {
  PortForwardRule,
  PortForwardStartRequest,
  PortForwardType,
  SavedForwardRule,
  SessionInfo,
} from "@shared/ipc-contract";

const FORWARD_TYPES: PortForwardType[] = ["local", "remote", "dynamic"];
const MAX_LABEL_LENGTH = 100;

interface SavedForwardsFile {
  version: 1;
  rules: SavedForwardRule[];
}

const DEFAULT_FILE: SavedForwardsFile = { version: 1, rules: [] };

function coercePort(value: unknown, field: string, context: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${context}: ${field} must be a whole number from 1 to 65535`);
  }
  return value;
}

function coerceForwardHost(value: unknown, field: string, context: string, fallback?: string): string {
  const host = typeof value === "string" ? value.trim() : "";
  if (!host && fallback !== undefined) return fallback;
  if (!host || host.length > 255 || !isValidHost(host)) {
    throw new Error(`${context}: ${field} must be a host name or address without spaces or control characters`);
  }
  return host;
}

/**
 * Checks an untrusted rule (from IPC) and returns a clean copy: a known type,
 * ports 1–65535, hosts without whitespace or control characters, a
 * destination for local and remote forwards (and none for dynamic), and a
 * short single-line label. The listen address defaults to 127.0.0.1.
 */
export function coerceSavedForwardRule(value: unknown, context = "portForward:saveRule"): SavedForwardRule {
  if (typeof value !== "object" || value === null) throw new Error(`${context}: expected an object payload`);
  const obj = value as Record<string, unknown>;
  const profileId = typeof obj.profileId === "string" ? obj.profileId : "";
  if (!profileId) throw new Error(`${context}: missing required string "profileId"`);
  const type = obj.type as PortForwardType;
  if (!FORWARD_TYPES.includes(type)) throw new Error(`${context}: invalid type "${String(obj.type)}"`);

  const needsDestination = type !== "dynamic";
  const rawLabel = typeof obj.label === "string" ? obj.label : "";
  const label = [...rawLabel]
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
    .join("")
    .trim()
    .slice(0, MAX_LABEL_LENGTH);

  return {
    id: typeof obj.id === "string" ? obj.id : "",
    profileId,
    type,
    srcHost: coerceForwardHost(obj.srcHost, "srcHost", context, "127.0.0.1"),
    srcPort: coercePort(obj.srcPort, "srcPort", context),
    dstHost: needsDestination ? coerceForwardHost(obj.dstHost, "dstHost", context) : null,
    dstPort: needsDestination ? coercePort(obj.dstPort, "dstPort", context) : null,
    autoStart: obj.autoStart === true,
    label: label || null,
  };
}

export class SavedForwardsStore {
  constructor(private readonly store = new DataStore<SavedForwardsFile>("saved-forwards.json", DEFAULT_FILE)) {}

  private async rules(): Promise<SavedForwardRule[]> {
    const data = await this.store.load();
    // A hand-edited or damaged file: keep whatever entries still look like rules.
    if (!Array.isArray(data.rules)) data.rules = [];
    return data.rules;
  }

  async list(profileId: string): Promise<SavedForwardRule[]> {
    return (await this.rules()).filter((rule) => rule.profileId === profileId).map((rule) => ({ ...rule }));
  }

  /** Adds a rule (id "") or replaces an existing one; returns it as stored. */
  async save(input: SavedForwardRule): Promise<SavedForwardRule> {
    const data = await this.store.load();
    const rules = await this.rules();
    let rule: SavedForwardRule;
    if (input.id === "") {
      rule = { ...input, id: randomUUID() };
      rules.push(rule);
    } else {
      const index = rules.findIndex((r) => r.id === input.id);
      if (index === -1) throw new Error("That saved tunnel no longer exists");
      if (rules[index].profileId !== input.profileId)
        throw new Error("A saved tunnel can't be moved to another connection");
      rule = { ...input };
      rules[index] = rule;
    }
    await this.store.save(data);
    return { ...rule };
  }

  async delete(id: string): Promise<void> {
    const data = await this.store.load();
    const rules = await this.rules();
    const kept = rules.filter((rule) => rule.id !== id);
    if (kept.length === rules.length) return;
    data.rules = kept;
    await this.store.save(data);
  }

  /** Removes every rule of a deleted profile; returns how many there were. */
  async deleteForProfile(profileId: string): Promise<number> {
    const data = await this.store.load();
    const rules = await this.rules();
    const kept = rules.filter((rule) => rule.profileId !== profileId);
    const removed = rules.length - kept.length;
    if (removed > 0) {
      data.rules = kept;
      await this.store.save(data);
    }
    return removed;
  }
}

export const savedForwardsStore = new SavedForwardsStore();

/** The port-forward manager's start(), narrowed so auto-start is tested with a fake. */
export interface ForwardStarter {
  start(request: PortForwardStartRequest, options: { keepOnError: true }): Promise<PortForwardRule>;
}

/**
 * Starts every autoStart rule of the session's profile (ssh/sftp only).
 * A rule that fails (port in use, server refuses) is kept by the manager in
 * state "error" and announced with portForward:update; it never fails the
 * connect, and the other rules still start.
 */
export async function autoStartSavedForwards(
  info: SessionInfo,
  starter: ForwardStarter,
  store: Pick<SavedForwardsStore, "list"> = savedForwardsStore,
): Promise<PortForwardRule[]> {
  if (!info.profileId || (info.protocol !== "ssh" && info.protocol !== "sftp")) return [];
  let rules: SavedForwardRule[];
  try {
    rules = (await store.list(info.profileId)).filter((rule) => rule.autoStart);
  } catch (err) {
    logger.warn("saved-forwards", "Couldn't read saved tunnels", err);
    return [];
  }
  const started: PortForwardRule[] = [];
  for (const rule of rules) {
    try {
      const live = await starter.start(
        {
          sessionId: info.sessionId,
          type: rule.type,
          srcHost: rule.srcHost,
          srcPort: rule.srcPort,
          dstHost: rule.dstHost ?? undefined,
          dstPort: rule.dstPort ?? undefined,
        },
        { keepOnError: true },
      );
      if (live.state === "error") {
        logger.warn("saved-forwards", "Saved tunnel didn't start", { ruleId: rule.id, error: live.error });
      }
      started.push(live);
    } catch (err) {
      logger.warn("saved-forwards", "Saved tunnel didn't start", { ruleId: rule.id, err });
    }
  }
  return started;
}
