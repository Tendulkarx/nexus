import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastCenter } from "./toast-center";

describe("ToastCenter", () => {
  let shown: Set<string>;
  let held: boolean;
  let center: ToastCenter;
  const titles = () => center.getSnapshot().items.map((item) => item.title);
  const notices = () => center.getSnapshot().notices.map((item) => item.title);

  beforeEach(() => {
    vi.useFakeTimers();
    shown = new Set();
    held = false;
    center = new ToastCenter({ show: (i) => shown.add(i.key), hide: (key) => shown.delete(key) }, () => held);
  });
  afterEach(() => vi.useRealTimers());

  it("stops the clock while a dialog hides them", () => {
    center.raise("error", "Failed");
    center.raise("success", "Saved");
    vi.advanceTimersByTime(3000);
    center.setModalOpen(true);
    vi.advanceTimersByTime(60_000);
    expect(titles()).toEqual(["Saved", "Failed"]);
    expect(notices()).toEqual([]);
    center.setModalOpen(false);
    vi.advanceTimersByTime(1999);
    expect(titles()).toEqual(["Saved", "Failed"]);
    vi.advanceTimersByTime(1);
    expect(titles()).toEqual(["Failed"]);
  });

  it("gives an error behind another its full time once it's in front", () => {
    center.raise("error", "Failed");
    vi.advanceTimersByTime(1000);
    center.raise("success", "Saved");
    vi.advanceTimersByTime(5000);
    expect(titles()).toEqual(["Failed"]);
    vi.advanceTimersByTime(3999);
    expect(titles()).toEqual(["Failed"]);
    vi.advanceTimersByTime(1);
    expect(titles()).toEqual([]);
    expect(shown.size).toBe(0);
  });

  it("shows only errors and warnings raised during the dialog in it", () => {
    center.raise("error", "Before", { duration: Infinity });
    center.setModalOpen(true);
    center.raise("success", "Copied");
    center.raise("warning", "Careful", { duration: Infinity });
    center.raise("error", "Failed");
    expect(notices()).toEqual(["Failed", "Careful"]);
    // Seen for its five seconds in the dialog, so it doesn't come back.
    vi.advanceTimersByTime(5000);
    expect(notices()).toEqual(["Careful"]);
    center.setModalOpen(false);
    expect(titles()).toEqual(["Careful", "Copied", "Before"]);
    center.setModalOpen(true);
    expect(notices()).toEqual([]);
  });

  it("keeps one with a button until the corner can show it", () => {
    center.setModalOpen(true);
    center.raise("error", "Failed", { action: { label: "Edit", onClick: () => {} } });
    vi.advanceTimersByTime(60_000);
    expect(notices()).toEqual(["Failed"]);
    center.setModalOpen(false);
    vi.advanceTimersByTime(5000);
    expect(titles()).toEqual([]);
  });

  it("brings one raised again to the front with a new clock", () => {
    center.raise("error", "Server A", { id: "a" });
    center.raise("error", "Server B", { duration: Infinity });
    vi.advanceTimersByTime(4000);
    center.raise("error", "Server A again", { id: "a" });
    expect(titles()).toEqual(["Server A again", "Server B"]);
    expect(shown.size).toBe(2);
    vi.advanceTimersByTime(4999);
    expect(titles()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(titles()).toEqual(["Server B"]);
  });

  it("removes dismissed ones wherever they're showing", () => {
    center.setModalOpen(true);
    center.raise("error", "Failed", { id: "x", duration: Infinity });
    center.dismiss("x");
    center.setModalOpen(false);
    expect(titles()).toEqual([]);
    expect(shown.size).toBe(0);
    center.raise("error", "Closed in the corner", { duration: Infinity });
    center.closed(center.getSnapshot().items[0].key);
    expect(titles()).toEqual([]);
  });

  it("leaves one being read alone", () => {
    center.raise("info", "Reading");
    held = true;
    vi.advanceTimersByTime(20_500);
    expect(titles()).toEqual(["Reading"]);
    held = false;
    vi.advanceTimersByTime(1000);
    expect(titles()).toEqual([]);
  });

  it("takes away one dismissed before the corner had drawn it", () => {
    // Like Sonner: adding waits for a timer, hiding applies at once and only to what's already there.
    const drawn = new Map<string, unknown>();
    const late: ToastCenter = new ToastCenter({
      show: (item) =>
        void setTimeout(() => {
          drawn.set(item.key, item.title);
          late.shown(item.key);
        }),
      hide: (key) => drawn.delete(key),
    });
    late.raise("error", "First try", { id: "server", duration: Infinity });
    late.raise("error", "Second try", { id: "server", duration: Infinity });
    late.raise("error", "Other", { id: "other", duration: Infinity });
    late.dismiss("other");
    vi.advanceTimersByTime(10);
    expect([...drawn.values()]).toEqual(["Second try"]);
    expect(late.getSnapshot().items.map((item) => item.title)).toEqual(["Second try"]);
  });
});
