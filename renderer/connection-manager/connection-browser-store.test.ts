import { describe, expect, it, vi } from "vitest";

vi.mock("react", () => ({
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

import { selectConnection, selectConnectionGroup, useConnectionBrowser } from "./connection-browser-store";

describe("connection browser selection", () => {
  it("shares the selected profile without changing the current group", () => {
    selectConnectionGroup({ kind: "favorites" });
    selectConnection("server-1");

    expect(useConnectionBrowser()).toMatchObject({ show: { kind: "favorites" }, selectedId: "server-1" });
    selectConnection("server-2");
    expect(useConnectionBrowser()).toMatchObject({ show: { kind: "favorites" }, selectedId: "server-2" });
  });

  it("does not publish a new snapshot when selecting the same profile twice", () => {
    selectConnection("server-1");
    const snapshot = useConnectionBrowser();
    selectConnection("server-1");
    expect(useConnectionBrowser()).toBe(snapshot);
  });
});
