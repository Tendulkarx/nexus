import { EventEmitter } from "events";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../agent-socket.js", () => ({ findAgentSocket: vi.fn() }));

import {
  configureAuth,
  looksLikePasswordPrompt,
  makeAuthHandler,
  type AuthDeps,
  type AuthSubject,
  type SignIn,
} from "./ssh-auth.js";

import type { ConnectConfig } from "ssh2";

class FakeClient extends EventEmitter {
  end = vi.fn();
  _readyTimeout: NodeJS.Timeout | undefined = setTimeout(() => {}, 60_000);
}

const deps: AuthDeps = {
  readFile: vi.fn(async () => Buffer.from("KEY")),
  findAgent: vi.fn(async () => "/tmp/agent.sock"),
};

const subject = (overrides: Partial<AuthSubject> = {}): AuthSubject => ({
  role: "target",
  authType: "password",
  username: "deploy",
  host: "web-1",
  secret: "saved-pw",
  ...overrides,
});

/** Emits a keyboard-interactive challenge and returns what the client answered (or null if it never did). */
function challenge(client: FakeClient, prompts: { prompt: string; echo?: boolean }[], name = "", instructions = "") {
  return new Promise<string[] | null>((resolve) => {
    client.once("error", () => resolve(null));
    client.emit("keyboard-interactive", name, instructions, "", prompts, (answers: string[]) => resolve(answers));
  });
}

function signInWith(
  answer: { answers: string[]; remember?: boolean } | Error,
): SignIn & { asked: unknown[]; remembered: unknown[] } {
  const asked: unknown[] = [];
  const remembered: unknown[] = [];
  return {
    asked,
    remembered,
    ask: vi.fn(async (req) => {
      asked.push(req);
      if (answer instanceof Error) throw answer;
      return { answers: answer.answers, remember: answer.remember ?? false };
    }),
    remember: vi.fn(async (role, password) => void remembered.push([role, password])),
  };
}

describe("looksLikePasswordPrompt", () => {
  it("matches account password prompts but not new-password, confirmation or OTP prompts", () => {
    expect(looksLikePasswordPrompt("Password: ")).toBe(true);
    expect(looksLikePasswordPrompt("deploy@web-1's password:")).toBe(true);
    expect(looksLikePasswordPrompt("New password:")).toBe(false);
    expect(looksLikePasswordPrompt("Retype password:")).toBe(false);
    expect(looksLikePasswordPrompt("One-time password (OATH) for `deploy':")).toBe(false);
    expect(looksLikePasswordPrompt("Verification code:")).toBe(false);
  });
});

describe("makeAuthHandler", () => {
  it("tries none, then each method the server accepts, in order", () => {
    const next = makeAuthHandler(["none", "password", "keyboard-interactive"]);
    expect(next(null, null)).toBe("none");
    expect(next(["publickey", "keyboard-interactive"], false)).toBe("keyboard-interactive"); // password not accepted
    expect(next(["publickey", "keyboard-interactive"], false)).toBe(false);
  });

  it("after a partial success starts over, so keyboard-interactive can run a second round for the code", () => {
    const next = makeAuthHandler(["none", "password", "keyboard-interactive"]);
    expect(next(null, null)).toBe("none");
    expect(next(["password", "keyboard-interactive"], false)).toBe("password");
    expect(next(["keyboard-interactive"], false)).toBe("keyboard-interactive");
    expect(next(["keyboard-interactive"], true)).toBe("keyboard-interactive"); // password accepted via PAM, code next
    expect(next(["keyboard-interactive"], false)).toBe(false); // wrong code
  });

  it("agent, then the server's second factor", () => {
    const next = makeAuthHandler(["none", "agent", "keyboard-interactive"]);
    expect(next(null, null)).toBe("none");
    expect(next(["publickey", "keyboard-interactive"], false)).toBe("agent"); // the server calls it publickey
    expect(next(["keyboard-interactive"], true)).toBe("keyboard-interactive"); // key accepted, code still needed
  });

  it("gives up after too many partial successes", () => {
    const next = makeAuthHandler(["none", "keyboard-interactive"]);
    next(null, null);
    for (let i = 0; i < 5; i++) expect(next(["keyboard-interactive"], true)).toBe("keyboard-interactive");
    expect(next(["keyboard-interactive"], true)).toBe(false);
  });
});

describe("configureAuth", () => {
  describe("external encrypted keys", () => {
    let dir: string;
    let openSshKey: Buffer;
    let pemKey: Buffer;
    let plainKey: Buffer;
    beforeAll(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-auth-"));
      const keyPath = path.join(dir, "key");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", keyPath, "-N", "test-passphrase"]);
      openSshKey = await fs.readFile(keyPath);
      const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
      pemKey = Buffer.from(
        pair.privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "test-passphrase" }),
      );
      plainKey = Buffer.from(pair.privateKey.export({ type: "pkcs1", format: "pem" }));
    });
    afterAll(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("asks securely for OpenSSH and PEM passphrases on target and jump hosts, preserving MFA", async () => {
      for (const key of [openSshKey, pemKey]) {
        for (const role of ["target", "jump"] as const) {
          const signIn = signInWith({ answers: ["test-passphrase"] });
          const client = new FakeClient();
          const config: ConnectConfig = {};
          await configureAuth(
            client,
            config,
            subject({ role, authType: "key", privateKeyPath: "/external", secret: null }),
            signIn,
            { ...deps, readFile: async () => key },
          );
          expect(config.passphrase).toBe("test-passphrase");
          expect(signIn.asked[0]).toMatchObject({ prompts: [{ prompt: "Passphrase:", echo: false }] });
          expect(await challenge(client, [{ prompt: "Verification code:" }])).toEqual(["test-passphrase"]);
          expect(signIn.remembered).toEqual([]);
        }
      }
    });

    it("does not ask for unencrypted keys or when an explicit or managed passphrase exists", async () => {
      for (const [key, secret, managed] of [
        [plainKey, null, null],
        [openSshKey, "explicit", "managed"],
        [openSshKey, null, "managed"],
      ] as const) {
        const signIn = signInWith({ answers: ["unexpected"] });
        const config: ConnectConfig = {};
        await configureAuth(
          new FakeClient(),
          config,
          subject({ authType: "key", privateKeyPath: "/key", secret }),
          signIn,
          { ...deps, readFile: async () => key, managedKeyPassphrase: async () => managed },
        );
        expect(signIn.asked).toHaveLength(0);
        expect(config.passphrase).toBe(secret ?? managed ?? undefined);
      }
    });

    it("propagates cancellation and fails clearly when no window can ask", async () => {
      const keyDeps = { ...deps, readFile: async () => openSshKey };
      const keySubject = subject({ authType: "key", privateKeyPath: "/external", secret: null });
      await expect(
        configureAuth(new FakeClient(), {}, keySubject, signInWith(new Error("Sign-in cancelled")), keyDeps),
      ).rejects.toThrow("Sign-in cancelled");
      await expect(configureAuth(new FakeClient(), {}, keySubject, undefined, keyDeps)).rejects.toThrow(
        /no window to ask/,
      );
    });
  });

  it("key: reads the key file, uses the secret as passphrase, and always offers keyboard-interactive", async () => {
    const config: ConnectConfig = {};
    await configureAuth(
      new FakeClient(),
      config,
      subject({ authType: "key", privateKeyPath: "/k", secret: "pp" }),
      undefined,
      deps,
    );
    expect(config).toMatchObject({ privateKey: Buffer.from("KEY"), passphrase: "pp", tryKeyboard: true });
    expect(config.password).toBeUndefined();
  });

  it("key without a key file fails before connecting", async () => {
    await expect(configureAuth(new FakeClient(), {}, subject({ authType: "key" }), undefined, deps)).rejects.toThrow(
      /no private key/,
    );
  });

  it("uses a managed key passphrase for target and jump hosts unless the profile supplies one", async () => {
    const managedKeyPassphrase = vi.fn(async () => "managed-passphrase");
    for (const role of ["target", "jump"] as const) {
      const config: ConnectConfig = {};
      await configureAuth(
        new FakeClient(),
        config,
        subject({ role, authType: "key", privateKeyPath: "/managed", secret: null }),
        undefined,
        { ...deps, managedKeyPassphrase },
      );
      expect(config.passphrase).toBe("managed-passphrase");
    }
    const config: ConnectConfig = {};
    await configureAuth(
      new FakeClient(),
      config,
      subject({ authType: "key", privateKeyPath: "/managed", secret: "explicit" }),
      undefined,
      { ...deps, managedKeyPassphrase },
    );
    expect(config.passphrase).toBe("explicit");
    expect(managedKeyPassphrase).toHaveBeenCalledTimes(2);
  });

  it("agent: signs in with the agent socket and needs no secret", async () => {
    const config: ConnectConfig = {};
    await configureAuth(new FakeClient(), config, subject({ authType: "agent", secret: null }), undefined, deps);
    expect(config).toMatchObject({ agent: "/tmp/agent.sock", tryKeyboard: true });
    expect(config.password).toBeUndefined();
  });

  it("agent: no agent running fails with the agent's message", async () => {
    const noAgent: AuthDeps = { ...deps, findAgent: async () => Promise.reject(new Error("No SSH agent is running.")) };
    await expect(
      configureAuth(new FakeClient(), {}, subject({ authType: "agent" }), undefined, noAgent),
    ).rejects.toThrow(/No SSH agent/);
  });

  it("password: answers a lone Password: challenge with the saved secret, once, without asking", async () => {
    const client = new FakeClient();
    const signIn = signInWith({ answers: ["typed"] });
    await configureAuth(client, {}, subject(), signIn, deps);
    expect(await challenge(client, [{ prompt: "Password: " }])).toEqual(["saved-pw"]);
    expect(signIn.asked).toHaveLength(0);
    // A second one means the saved password was wrong: ask.
    expect(await challenge(client, [{ prompt: "Password: " }])).toEqual(["typed"]);
    expect(signIn.asked).toHaveLength(1);
  });

  it("asks the user for an MFA challenge (any auth type), passing the server's text through, and pauses the handshake timer", async () => {
    const client = new FakeClient();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const signIn = signInWith({ answers: ["123456"] });
    await configureAuth(client, {}, subject({ authType: "agent", secret: null }), signIn, deps);
    expect(await challenge(client, [{ prompt: "Verification code: ", echo: true }], "Duo", "Enter a code")).toEqual([
      "123456",
    ]);
    expect(signIn.asked[0]).toEqual({
      sessionLabel: "deploy@web-1",
      title: "Duo",
      instructions: "Enter a code",
      prompts: [{ prompt: "Verification code: ", echo: true }],
    });
    expect(clear).toHaveBeenCalledWith(client._readyTimeout);
    clear.mockRestore();
  });

  it("answers an empty challenge without asking", async () => {
    const client = new FakeClient();
    const signIn = signInWith({ answers: [] });
    await configureAuth(client, {}, subject(), signIn, deps);
    expect(await challenge(client, [])).toEqual([]);
    expect(signIn.asked).toHaveLength(0);
  });

  it("cancelling fails the connect with 'Sign-in cancelled' (emitted as the client's error) and records it", async () => {
    const client = new FakeClient();
    const signIn = signInWith(new Error("Sign-in cancelled"));
    const handle = await configureAuth(client, {}, subject({ authType: "key", privateKeyPath: "/k" }), signIn, deps);
    const errors: Error[] = [];
    client.on("error", (e) => errors.push(e));
    expect(await challenge(client, [{ prompt: "Code:" }])).toBeNull();
    expect(errors[0].message).toBe("Sign-in cancelled");
    expect(handle.failure?.message).toBe("Sign-in cancelled");
    expect(client.end).toHaveBeenCalled();
  });

  it("with no window to ask, an MFA challenge fails with a clear reason", async () => {
    const client = new FakeClient();
    const handle = await configureAuth(client, {}, subject(), { ask: null, remember: null }, deps);
    client.on("error", () => {});
    expect(await challenge(client, [{ prompt: "Code:" }])).toBeNull();
    expect(handle.failure?.message).toMatch(/no window to ask/);
  });

  it("password with none saved: asks before connecting (one hidden prompt) and remembers it only after sign-in succeeds", async () => {
    const client = new FakeClient();
    const signIn = signInWith({ answers: ["typed-pw"], remember: true });
    const config: ConnectConfig = {};
    const handle = await configureAuth(client, config, subject({ secret: null }), signIn, deps);
    expect(signIn.asked[0]).toMatchObject({ prompts: [{ prompt: "Password:", echo: false }] });
    expect(config.password).toBe("typed-pw");
    expect(handle.secret).toBe("typed-pw");
    expect(signIn.remembered).toEqual([]);
    client.emit("ready");
    await Promise.resolve();
    expect(signIn.remembered).toEqual([["target", "typed-pw"]]);
  });

  it("password with none saved and nobody to ask fails as before", async () => {
    await expect(configureAuth(new FakeClient(), {}, subject({ secret: null }), undefined, deps)).rejects.toThrow(
      "No password provided for this connection",
    );
    await expect(
      configureAuth(new FakeClient(), {}, subject({ secret: null, role: "jump" }), undefined, deps),
    ).rejects.toThrow(/jump host/);
  });

  it("doesn't remember a typed password the user didn't ask to keep", async () => {
    const client = new FakeClient();
    const signIn = signInWith({ answers: ["typed-pw"], remember: false });
    await configureAuth(client, {}, subject({ secret: null }), signIn, deps);
    client.emit("ready");
    await Promise.resolve();
    expect(signIn.remembered).toEqual([]);
  });
});
