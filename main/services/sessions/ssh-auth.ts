/**
 * How every ssh2 connection Nexus makes signs in — SshSession, jump hosts,
 * mosh's bootstrap — for authType "password", "key" and "agent":
 *
 * - "key" reads the private key file (the saved secret is its passphrase).
 * - "agent" uses the running SSH agent (agent-socket.ts finds it).
 * - "password" uses the saved password. When none is saved, the user is asked
 *   (auth:prompt) before connecting; ticking "remember" saves it.
 *
 * keyboard-interactive is always offered as well, so MFA/OTP challenges work.
 * A lone "Password:" challenge on a password profile is answered with the
 * saved password, once; anything else is shown to the user. Cancelling or
 * timing out fails the connect with that reason instead of ssh2's generic
 * "All configured authentication methods failed".
 */
import * as fsp from "fs/promises";
import ssh2 from "ssh2";

import { logger } from "../../logger.js";
import { findAgentSocket } from "../agent-socket.js";

import type { AuthAnswer, AuthPromptRequest, PromptTarget } from "../auth-prompts.js";
import type { AuthType } from "@shared/ipc-contract";
import type { ConnectConfig, KeyboardInteractiveCallback, Prompt } from "ssh2";

export type SignInRole = "target" | "jump";

/** What a connection may do when it needs the user: ask them, and save a password they typed. */
export interface SignIn {
  ask: ((request: AuthPromptRequest) => Promise<AuthAnswer>) | null;
  /** Saves a typed password as the profile's (or its jump host's) secret; null for unsaved profiles. */
  remember: ((role: SignInRole, password: string) => Promise<void>) | null;
}

/** For callers outside a window's connect (tests, background work): nothing can be asked. */
export const NO_SIGN_IN: SignIn = { ask: null, remember: null };

/** Builds the SignIn for prompts shown in `target` (sessions that connect lazily ask the window that needs them). */
export type SignInFactory = (target: PromptTarget | null) => SignIn;
export const NO_SIGN_IN_FACTORY: SignInFactory = () => NO_SIGN_IN;

/** The bits of ssh2's Client sign-in touches; a plain EventEmitter in tests. */
export interface AuthClient {
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  emit(event: string, ...args: unknown[]): boolean;
  end(): unknown;
}

export interface AuthSubject {
  role: SignInRole;
  authType: AuthType;
  username: string;
  host: string;
  privateKeyPath?: string | null;
  /** Saved or typed password, or the key's passphrase. */
  secret: string | null;
}

export interface AuthDeps {
  readFile: (path: string) => Promise<Buffer>;
  findAgent: () => Promise<string>;
  managedKeyPassphrase?: (path: string) => Promise<string | null>;
}

const defaultDeps: AuthDeps = {
  readFile: (p) => fsp.readFile(p),
  findAgent: () => findAgentSocket(),
  managedKeyPassphrase: async (p) => (await import("../ssh-key-manager.js")).managedKeyPassphrase(p),
};

/** The outcome of setting up sign-in; `secret` tracks a password typed during it. */
export interface AuthHandle {
  secret: string | null;
  /** A typed password the user asked to save; saved once the server accepts it ("ready"). */
  remember: string | null;
  /** Set when the user cancelled or a prompt failed; the connect should report this instead of ssh2's error. */
  failure: Error | null;
}

/**
 * ssh2 fails the connection when the handshake isn't done within
 * readyTimeout, and that clock keeps running while a host-key dialog or a
 * sign-in prompt waits for the user. Clearing ssh2's (private) timer while
 * the user is asked keeps a slow answer from turning into "Timed out while
 * waiting for handshake".
 */
export function pauseHandshakeTimeout(client: unknown): void {
  const timer = (client as { _readyTimeout?: NodeJS.Timeout })._readyTimeout;
  if (timer) clearTimeout(timer);
}

/**
 * True for a prompt asking for the account password ("Password:",
 * "deploy@web-1's password:"), not a new one, a confirmation or a one-time code.
 */
export function looksLikePasswordPrompt(prompt: string): boolean {
  if (!/password/i.test(prompt)) return false;
  return !/\b(new|again|retype|re-enter|confirm|one[- ]time|otp|oath|token|code|passcode)\b/i.test(prompt);
}

type AuthMethod = "none" | "password" | "publickey" | "agent" | "keyboard-interactive";
/** Stops a server that keeps answering "partial success" from looping forever. */
const MAX_PARTIAL_ROUNDS = 5;

/**
 * ssh2's authHandler: tries `methods` in order, skipping ones the server
 * doesn't list as acceptable. ssh2's built-in handler walks its list once,
 * so after a partial success (password or key accepted, a code still needed)
 * it can't use keyboard-interactive a second time — which is exactly what
 * PAM with Google Authenticator or Duo asks for. Here a partial success
 * starts the list again over whatever the server still accepts.
 */
export function makeAuthHandler(methods: AuthMethod[]) {
  let index = 0;
  let partialRounds = 0;
  return (authsLeft: string[] | null, partialSuccess: boolean | null): AuthMethod | false => {
    if (partialSuccess) {
      if (++partialRounds > MAX_PARTIAL_ROUNDS) return false;
      index = 0;
    }
    while (index < methods.length) {
      const method = methods[index++];
      if (method === "none") {
        if (!partialSuccess && partialRounds === 0) return method;
        continue;
      }
      // Servers list agent sign-in as "publickey" (the agent signs; the server sees a public key).
      const onTheWire = method === "agent" ? "publickey" : method;
      if (!authsLeft || authsLeft.includes(onTheWire)) return method;
    }
    return false;
  };
}

function labelOf(subject: AuthSubject): string {
  return subject.username ? `${subject.username}@${subject.host}` : subject.host;
}

function rememberQuietly(signIn: SignIn, role: SignInRole, password: string): void {
  signIn.remember?.(role, password).catch((err) => logger.warn("ssh-auth", "Couldn't save the password", err));
}

async function askForPassword(subject: AuthSubject, signIn: SignIn): Promise<AuthAnswer> {
  if (!signIn.ask) {
    throw new Error(
      subject.role === "jump"
        ? "No password provided for the jump host connection"
        : "No password provided for this connection",
    );
  }
  const label = labelOf(subject);
  const answer = await signIn.ask({
    sessionLabel: label,
    title: subject.role === "jump" ? "Jump host password" : "Password",
    instructions: `No password is saved for ${label}.`,
    prompts: [{ prompt: "Password:", echo: false }],
  });
  return answer;
}

function needsKeyPassphrase(key: Buffer): boolean {
  const parsed = ssh2.utils.parseKey(key);
  return parsed instanceof Error && /encrypted.*no passphrase given/i.test(parsed.message);
}

async function askForKeyPassphrase(subject: AuthSubject, signIn: SignIn): Promise<string> {
  if (!signIn.ask)
    throw new Error(`The private key for ${labelOf(subject)} needs a passphrase, but there is no window to ask in`);
  const answer = await signIn.ask({
    sessionLabel: labelOf(subject),
    title: subject.role === "jump" ? "Jump host key passphrase" : "Private key passphrase",
    instructions: "Enter the passphrase for the selected private key.",
    prompts: [{ prompt: "Passphrase:", echo: false }],
  });
  const passphrase = answer.answers[0] ?? "";
  if (!passphrase) throw new Error("No private key passphrase was provided");
  return passphrase;
}

/**
 * Fills in `config`'s credentials for `subject` and wires keyboard-interactive
 * on `client`. Call before client.connect(). Throws (before connecting) for a
 * missing key file, no running agent, or a password the user wouldn't give.
 */
export async function configureAuth(
  client: AuthClient,
  config: ConnectConfig,
  subject: AuthSubject,
  signIn: SignIn = NO_SIGN_IN,
  deps: AuthDeps = defaultDeps,
): Promise<AuthHandle> {
  const handle: AuthHandle = { secret: subject.secret, remember: null, failure: null };

  if (subject.authType === "key") {
    if (!subject.privateKeyPath) {
      throw new Error(
        subject.role === "jump"
          ? "Jump host key authentication selected but no private key file was provided"
          : "Key authentication selected but no private key file was provided",
      );
    }
    config.privateKey = await deps.readFile(subject.privateKeyPath);
    let passphrase = subject.secret ?? (await deps.managedKeyPassphrase?.(subject.privateKeyPath));
    if (!passphrase && needsKeyPassphrase(config.privateKey)) {
      passphrase = await askForKeyPassphrase(subject, signIn);
    }
    if (passphrase) config.passphrase = passphrase;
  } else if (subject.authType === "agent") {
    config.agent = await deps.findAgent();
  } else {
    if (!handle.secret) {
      const answer = await askForPassword(subject, signIn);
      handle.secret = answer.answers[0] ?? "";
      if (answer.remember) handle.remember = handle.secret;
    }
    config.password = handle.secret;
  }

  // Only a password the server accepted is worth keeping.
  client.once("ready", () => {
    if (handle.remember !== null) rememberQuietly(signIn, subject.role, handle.remember);
  });
  config.tryKeyboard = true;
  // ssh2's own order: the chosen method, then keyboard-interactive (MFA, or a server that only does that).
  const primary: AuthMethod =
    subject.authType === "key" ? "publickey" : subject.authType === "agent" ? "agent" : "password";
  config.authHandler = makeAuthHandler(["none", primary, "keyboard-interactive"]);
  let answeredFromSecret = false;
  client.on(
    "keyboard-interactive",
    (name: string, instructions: string, _lang: string, prompts: Prompt[], finish: KeyboardInteractiveCallback) => {
      if (prompts.length === 0) {
        finish([]);
        return;
      }
      const lonePassword = prompts.length === 1 && looksLikePasswordPrompt(prompts[0].prompt);
      if (subject.authType === "password" && lonePassword && handle.secret !== null && !answeredFromSecret) {
        // Once only: a second "Password:" means the saved one was wrong, so the user gets asked.
        answeredFromSecret = true;
        finish([handle.secret]);
        return;
      }
      const fail = (err: Error) => {
        handle.failure = err;
        // Rejects whatever is waiting for "ready" (ssh2-sftp-client, our own connect wrappers), then drops the socket.
        client.emit("error", err);
        client.end();
      };
      if (!signIn.ask) {
        fail(new Error(`${labelOf(subject)} asks for more sign-in details, but there's no window to ask in`));
        return;
      }
      pauseHandshakeTimeout(client);
      signIn
        .ask({
          sessionLabel: labelOf(subject),
          title: name ?? "",
          instructions: instructions ?? "",
          prompts: prompts.map((p) => ({ prompt: p.prompt, echo: p.echo === true })),
        })
        .then((answer) => {
          if (subject.authType === "password" && lonePassword && prompts[0].echo !== true) {
            handle.secret = answer.answers[0] ?? "";
            handle.remember = answer.remember ? handle.secret : null;
          }
          finish(answer.answers);
        })
        .catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
    },
  );
  return handle;
}
