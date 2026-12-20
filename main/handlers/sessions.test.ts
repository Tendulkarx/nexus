/**
 * The session handlers' wiring: session:connect passes the asking window down for sign-in prompts,
 * claims the session for it and starts saved tunnels; session:disconnect runs the teardown hook,
 * which cancels the session's transfers and closes its edit watchers and port forwards.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";

const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => handlers.set(channel, fn),
  },
}));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const editManager = { closeForSession: vi.fn() };
const transferManager = { cancelForSession: vi.fn() };
const portForwardManager = { closeForSession: vi.fn(async () => undefined), start: vi.fn() };
const sessionOwnership = { claim: vi.fn(), forget: vi.fn(), setOrphanHandler: vi.fn() };
const autoStartSavedForwards = vi.fn(async () => []);
const signInFactoryFor = vi.fn((profileId: string | undefined) => ({ profileId }));

// A small stand-in for SessionManager that keeps its teardown contract: hooks run on disconnect, before close.
const order: string[] = [];
const hooks: ((id: string) => Promise<void> | void)[] = [];
const live = new Set<string>();
const sessionManager = {
  addTeardownHook: (hook: (id: string) => Promise<void> | void) => void hooks.push(hook),
  connect: vi.fn(async () => {
    live.add("s1");
    return { sessionId: "s1", profileId: "p1", protocol: "ssh" };
  }),
  has: (id: string) => live.has(id),
  disconnect: vi.fn(async (id: string) => {
    if (!live.delete(id)) return;
    for (const hook of hooks) await hook(id);
    order.push("close");
  }),
};

vi.mock("../services/edit-manager.js", () => ({ editManager }));
vi.mock("../services/transfer-manager.js", () => ({ transferManager }));
vi.mock("../services/port-forward-manager.js", () => ({ portForwardManager }));
vi.mock("../services/session-ownership.js", () => ({ sessionOwnership }));
vi.mock("../services/session-manager.js", () => ({ sessionManager }));
vi.mock("../services/saved-forwards-store.js", () => ({ autoStartSavedForwards }));
vi.mock("../services/sign-in.js", () => ({ signInFactoryFor }));
vi.mock("../services/sessions/serial-session.js", () => ({ listSerialPorts: vi.fn() }));
vi.mock("../services/x11.js", () => ({ findLocalDisplay: vi.fn(), isXQuartzInstalled: vi.fn() }));

const { registerSessionHandlers } = await import("./sessions.js");

beforeAll(() => registerSessionHandlers());

describe("session handlers", () => {
  const sender = { id: 3 };

  it("session:connect hands the asking window to the connect for sign-in prompts, claims the session and starts saved tunnels", async () => {
    const info = await handlers.get("session:connect")!({ sender }, { profileId: "p1" });
    expect(sessionManager.connect).toHaveBeenCalledWith(
      { profileId: "p1", inlineProfile: undefined, secret: null },
      { owner: sender, signInFor: { profileId: "p1" } },
    );
    expect(sessionOwnership.claim).toHaveBeenCalledWith("s1", sender);
    expect(autoStartSavedForwards).toHaveBeenCalledWith(info, portForwardManager);
  });

  it("session:disconnect cancels the session's transfers and closes its edit watchers and forwards before the connection", async () => {
    transferManager.cancelForSession.mockImplementation(() => void order.push("transfers"));
    editManager.closeForSession.mockImplementation(() => void order.push("edits"));
    portForwardManager.closeForSession.mockImplementation(async () => void order.push("forwards"));
    await handlers.get("session:disconnect")!({ sender }, { sessionId: "s1" });
    expect(transferManager.cancelForSession).toHaveBeenCalledWith("s1");
    expect(editManager.closeForSession).toHaveBeenCalledWith("s1");
    expect(portForwardManager.closeForSession).toHaveBeenCalledWith("s1");
    expect(sessionOwnership.forget).toHaveBeenCalledWith("s1");
    expect(order).toEqual(["edits", "transfers", "forwards", "close"]);
  });

  it("a connect that fails (e.g. sign-in cancelled) reports the error and claims nothing", async () => {
    sessionOwnership.claim.mockClear();
    autoStartSavedForwards.mockClear();
    sessionManager.connect.mockRejectedValueOnce(new Error("Sign-in cancelled"));
    await expect(handlers.get("session:connect")!({ sender }, { profileId: "p1" })).rejects.toThrow(
      "Sign-in cancelled",
    );
    expect(sessionOwnership.claim).not.toHaveBeenCalled();
    expect(autoStartSavedForwards).not.toHaveBeenCalled();
  });
});
