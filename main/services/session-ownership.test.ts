import { EventEmitter } from "events";

import { describe, it, expect, vi, beforeEach } from "vitest";

import { SessionOwnership, type OrphanHandler } from "./session-ownership.js";

class FakeWebContents extends EventEmitter {
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    this.destroyed = true;
    this.emit("destroyed");
  }
}

describe("SessionOwnership", () => {
  let ownership: SessionOwnership;
  let orphaned: ReturnType<typeof vi.fn<OrphanHandler>>;
  let main: FakeWebContents;
  let popout: FakeWebContents;

  beforeEach(() => {
    ownership = new SessionOwnership();
    orphaned = vi.fn<OrphanHandler>();
    ownership.setOrphanHandler(orphaned);
    main = new FakeWebContents(1);
    popout = new FakeWebContents(2);
  });

  it("closes a window's sessions when it is destroyed", () => {
    ownership.claim("s1", main);
    ownership.claim("s2", main);
    main.destroy();
    expect(orphaned).toHaveBeenCalledWith(["s1", "s2"], "window closed");
  });

  it("keeps a session another window still uses (popped out)", () => {
    ownership.claim("s1", main);
    ownership.claim("s1", popout);
    main.destroy();
    expect(orphaned).not.toHaveBeenCalled();
    expect(ownership.isOwnedBy("s1", 2)).toBe(true);
    popout.destroy();
    expect(orphaned).toHaveBeenCalledWith(["s1"], "window closed");
  });

  it("treats a crash and a main-frame reload like closing", () => {
    ownership.claim("s1", main);
    main.emit("render-process-gone", {}, { reason: "crashed" });
    expect(orphaned).toHaveBeenLastCalledWith(["s1"], "renderer crashed");

    ownership.claim("s2", main);
    main.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(orphaned).toHaveBeenLastCalledWith(["s2"], "window reloaded");
  });

  it("ignores same-document and sub-frame navigations", () => {
    ownership.claim("s1", main);
    main.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    main.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(orphaned).not.toHaveBeenCalled();
  });

  it("attaches listeners once per window however many sessions it claims", () => {
    ownership.claim("s1", main);
    ownership.claim("s2", main);
    expect(main.listenerCount("destroyed")).toBe(1);
    expect(main.listenerCount("did-start-navigation")).toBe(1);
  });

  it("forget() stops tracking an ended session", () => {
    ownership.claim("s1", main);
    ownership.forget("s1");
    main.destroy();
    expect(orphaned).not.toHaveBeenCalled();
    expect(ownership.isOwnedBy("s1", 1)).toBe(false);
  });

  it("orphans a session claimed by a window that's already gone", () => {
    main.destroyed = true;
    ownership.claim("s1", main);
    expect(orphaned).toHaveBeenCalledWith(["s1"], "window closed while connecting");
  });

  it("isOwnedBy() is false for windows that never claimed the session", () => {
    ownership.claim("s1", main);
    expect(ownership.isOwnedBy("s1", 1)).toBe(true);
    expect(ownership.isOwnedBy("s1", 2)).toBe(false);
    expect(ownership.isOwnedBy("nope", 1)).toBe(false);
  });

  it("unclaim() hands a session over to a popped-out window without closing it", () => {
    ownership.claim("s1", main);
    ownership.claim("s1", popout);
    ownership.unclaim("s1", main.id);
    main.destroy();
    expect(orphaned).not.toHaveBeenCalled();
    ownership.unclaim("s1", popout.id);
    expect(orphaned).toHaveBeenCalledWith(["s1"], "last window let go");
  });
});
