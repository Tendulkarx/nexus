import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionProfileDTO, SessionInfo } from "@shared/ipc-contract";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  openLocal: vi.fn(),
  disconnect: vi.fn(),
  setSession: vi.fn(),
  addOpenSession: vi.fn(),
  setActiveView: vi.fn(),
  toast: { error: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@renderer/lib/ipc", () => ({
  ipc: { session: { connect: mocks.connect, openLocal: mocks.openLocal, disconnect: mocks.disconnect } },
}));
vi.mock("@renderer/lib/sessions", () => ({ setSession: mocks.setSession }));
vi.mock("@renderer/lib/open-sessions-store", () => ({
  addOpenSession: mocks.addOpenSession,
  setActiveView: mocks.setActiveView,
}));
vi.mock("@renderer/lib/ui", () => ({ toast: mocks.toast }));

import { connectProfile, getConnectState } from "./connect-store";
import { openLocalShell } from "@renderer/lib/local-shell";

const profile: ConnectionProfileDTO = {
  id: "profile",
  name: "Server",
  protocol: "ssh",
  host: "example",
  port: 22,
  username: "user",
  authType: "password",
  tags: [],
  hasSecret: false,
};
const session: SessionInfo = {
  sessionId: "session",
  profileId: "profile",
  name: "Server",
  protocol: "ssh",
  host: "example",
  username: "user",
  homeDir: "/",
  supportsTerminal: true,
  kind: "file",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue(session);
  mocks.openLocal.mockResolvedValue({ ...session, protocol: "local", kind: "terminal" });
  mocks.disconnect.mockResolvedValue({ ok: true });
});

describe("restoring session layouts", () => {
  it("waits for the normal password prompt and cancellation never opens a session", async () => {
    const beforeOpen = vi.fn();
    const result = connectProfile(profile, { beforeOpen });
    expect(mocks.connect).not.toHaveBeenCalled();
    getConnectState().passwordRequests[0].resolve(null);
    expect(await result).toBeNull();
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(mocks.addOpenSession).not.toHaveBeenCalled();
  });

  it("sets the layout before adding a freshly authenticated profile tab", async () => {
    const beforeOpen = vi.fn();
    const result = connectProfile(profile, { beforeOpen });
    getConnectState().passwordRequests[0].resolve("typed-secret");
    expect(await result).toEqual(session);
    expect(mocks.connect).toHaveBeenCalledWith({ profileId: "profile", secret: "typed-secret" });
    expect(beforeOpen).toHaveBeenCalledWith(session);
    expect(beforeOpen.mock.invocationCallOrder[0]).toBeLessThan(mocks.addOpenSession.mock.invocationCallOrder[0]);
  });

  it("sets the layout before adding a local shell tab", async () => {
    const beforeOpen = vi.fn();
    await openLocalShell({ beforeOpen });
    expect(beforeOpen.mock.invocationCallOrder[0]).toBeLessThan(mocks.addOpenSession.mock.invocationCallOrder[0]);
  });

  it("disconnects a new session if installing its layout fails", async () => {
    const result = await connectProfile(
      { ...profile, hasSecret: true },
      {
        beforeOpen: () => {
          throw new Error("layout error");
        },
      },
    );
    expect(result).toBeNull();
    expect(mocks.disconnect).toHaveBeenCalledWith({ sessionId: session.sessionId });
    expect(mocks.addOpenSession).not.toHaveBeenCalled();
  });
});
