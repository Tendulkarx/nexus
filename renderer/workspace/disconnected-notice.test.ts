import { describe, expect, it } from "vitest";

import { disconnectedNotice, type NoticePart } from "./disconnected-notice.js";

const onScreenWhenShort = (parts: NoticePart[]) =>
  parts
    .filter((p) => !p.extra)
    .map((p) => p.text)
    .join(" ");

describe("disconnectedNotice", () => {
  it("keeps the reason, unsaved work and the countdown in a short window", () => {
    const parts = disconnectedNotice("Connection closed", true, { phase: "waiting", secondsLeft: 4, attempt: 3 });
    expect(onScreenWhenShort(parts)).toBe(
      "Disconnected: Connection closed. Unsaved changes in the editor are kept. Reconnecting in 4 s (attempt 3 of 5)…",
    );
    expect(parts.some((p) => p.extra)).toBe(true);
  });

  it("never drops why a reconnect failed", () => {
    const parts = disconnectedNotice(null, false, { phase: "gave-up", error: "Permission denied" });
    expect(onScreenWhenShort(parts)).toBe("Disconnected. Couldn't reconnect: Permission denied");
  });
});
