/**
 * Keyboard-interactive sign-in end to end: a real ssh2 Client (inside SshSession) against a small
 * ssh2 Server on 127.0.0.1 that asks for a password and then a one-time code, the way PAM with
 * Google Authenticator or Duo does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { generateHostKey } from "../ssh-host-key.js";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp", on: vi.fn(), isPackaged: false },
  dialog: { showMessageBox: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
}));
vi.mock("../app-settings-store.js", () => ({
  appSettingsStore: { getPreferences: vi.fn(async () => ({ sessions: { keepaliveSeconds: 0 } })) },
}));
vi.mock("./ssh-connect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ssh-connect.js")>()),
  verifyHostKey: vi.fn(async () => true),
}));

import ssh2 from "ssh2";

import { SshSession } from "./ssh-session.js";

import type { AuthAnswer, AuthPromptRequest } from "../auth-prompts.js";
import type { SignIn } from "./ssh-auth.js";
import type { ConnectionProfile } from "@shared/ipc-contract";
import type { AddressInfo } from "net";

const PASSWORD = "s3cret";
const CODE = "123456";
let server: ssh2.Server;
let port = 0;

beforeAll(async () => {
  const hostKey = generateHostKey();
  server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    let passwordOk = false;
    client.on("authentication", (ctx) => {
      if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"]);
      if (!passwordOk) {
        ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
          passwordOk = answers[0] === PASSWORD;
          // Partial success: the password was right, a code is still needed.
          if (passwordOk) ctx.reject(["keyboard-interactive"], true);
          else ctx.reject(["keyboard-interactive"]);
        });
        return;
      }
      ctx.prompt(
        [{ prompt: "Verification code: ", echo: false }],
        "Two-step verification",
        "Open your authenticator app",
        (answers) => (answers[0] === CODE ? ctx.accept() : ctx.reject()),
      );
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("sftp", (_accept, reject) => reject()); // terminal-only server
      });
    });
    client.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const profile = (): ConnectionProfile =>
  ({
    id: "it",
    name: "it",
    protocol: "ssh",
    host: "127.0.0.1",
    port,
    username: "tester",
    authType: "password",
    tags: [],
  }) as ConnectionProfile;

function signIn(answer: (req: AuthPromptRequest) => Promise<AuthAnswer>): SignIn & { asked: AuthPromptRequest[] } {
  const asked: AuthPromptRequest[] = [];
  return {
    asked,
    ask: (req) => {
      asked.push(req);
      return answer(req);
    },
    remember: null,
  };
}

describe("keyboard-interactive sign-in against a real SSH server", () => {
  it("answers the password challenge from the saved secret and asks the user only for the code", async () => {
    const s = signIn(async () => ({ answers: [CODE], remember: false }));
    const session = await SshSession.connect("it-1", profile(), PASSWORD, null, s);
    expect(session.info.kind).toBe("terminal");
    expect(s.asked).toEqual([
      {
        sessionLabel: "tester@127.0.0.1",
        title: "Two-step verification",
        instructions: "Open your authenticator app",
        prompts: [{ prompt: "Verification code: ", echo: false }],
      },
    ]);
    await session.close();
  }, 20_000);

  it("fails the connect with 'Sign-in cancelled' when the user cancels the code prompt", async () => {
    const s = signIn(async () => {
      throw new Error("Sign-in cancelled");
    });
    await expect(SshSession.connect("it-2", profile(), PASSWORD, null, s)).rejects.toThrow(/^Sign-in cancelled$/);
  }, 20_000);

  it("asks for the password too when none is saved", async () => {
    const s = signIn(async (req) => ({
      answers: [req.prompts[0].prompt.startsWith("Password") ? PASSWORD : CODE],
      remember: false,
    }));
    const session = await SshSession.connect("it-3", profile(), null, null, s);
    // Once before connecting (nothing saved), then the code; the password challenge reuses what was typed.
    expect(s.asked.map((r) => r.prompts[0].prompt)).toEqual(["Password:", "Verification code: "]);
    await session.close();
  }, 20_000);
});
