import { describe, it, expect } from "vitest";

import type { SavedForwardRule } from "@shared/ipc-contract";
import {
  EMPTY_DRAFT,
  describeForward,
  draftFromSaved,
  draftIsValid,
  isSameForward,
  toSavedRule,
  toStartRequest,
  validateForwardDraft,
} from "./forward-rules.js";

const local = { ...EMPTY_DRAFT, srcPort: "8080", dstHost: "db.internal", dstPort: "5432" };
const socks = { ...EMPTY_DRAFT, type: "dynamic" as const, srcPort: "1080" };

describe("validateForwardDraft", () => {
  it("needs a source port, and a destination for local and remote forwards", () => {
    expect(validateForwardDraft(EMPTY_DRAFT)).toEqual({
      srcPort: "Enter the local port",
      dstHost: "Enter where to forward to",
      dstPort: "Enter the destination port",
    });
    expect(draftIsValid(local)).toBe(true);
  });

  it("needs only the source port for SOCKS", () => {
    expect(validateForwardDraft(socks)).toEqual({});
  });

  it("checks port ranges", () => {
    expect(validateForwardDraft({ ...local, srcPort: "0" }).srcPort).toMatch(/1–65535/);
    expect(validateForwardDraft({ ...local, dstPort: "x" }).dstPort).toMatch(/number/);
  });
});

describe("requests", () => {
  it("builds a start request, defaulting the bind address", () => {
    expect(toStartRequest("s1", { ...local, srcHost: " " })).toEqual({
      sessionId: "s1",
      type: "local",
      srcHost: "127.0.0.1",
      srcPort: 8080,
      dstHost: "db.internal",
      dstPort: 5432,
    });
  });

  it("sends no destination for SOCKS", () => {
    expect(toStartRequest("s1", socks)).toEqual({
      sessionId: "s1",
      type: "dynamic",
      srcHost: "127.0.0.1",
      srcPort: 1080,
    });
    expect(toSavedRule("p1", socks)).toMatchObject({ dstHost: null, dstPort: null, id: "" });
  });

  it("round-trips a saved rule through the form", () => {
    const saved = toSavedRule("p1", { ...local, label: " DB ", autoStart: false }, "r1");
    expect(saved).toEqual({
      id: "r1",
      profileId: "p1",
      type: "local",
      srcHost: "127.0.0.1",
      srcPort: 8080,
      dstHost: "db.internal",
      dstPort: 5432,
      autoStart: false,
      label: "DB",
    });
    expect(toSavedRule("p1", draftFromSaved(saved), "r1")).toEqual(saved);
  });
});

describe("describeForward / isSameForward", () => {
  const saved: SavedForwardRule = toSavedRule("p1", local, "r1");

  it("reads like ssh -L", () => {
    expect(describeForward(saved)).toBe("127.0.0.1:8080 → db.internal:5432");
    expect(describeForward(toSavedRule("p1", socks))).toBe("SOCKS on 127.0.0.1:1080");
  });

  it("matches a live forward to its saved rule", () => {
    const live = { type: "local" as const, srcHost: "127.0.0.1", srcPort: 8080, dstHost: "db.internal", dstPort: 5432 };
    expect(isSameForward(live, saved)).toBe(true);
    expect(isSameForward({ ...live, dstPort: 5433 }, saved)).toBe(false);
  });
});
