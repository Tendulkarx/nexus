/**
 * SSH bootstrap helpers shared by SshSession (SFTP/SSH file sessions) and
 * MoshSession (which opens a plain ssh2 Client purely to run `mosh-server`
 * remotely and read its bootstrap output — see mosh-session.ts).
 */
import { BrowserWindow, dialog } from "electron";
import { Client } from "ssh2";

import { configureAuth, NO_SIGN_IN, pauseHandshakeTimeout, type SignIn } from "./ssh-auth.js";
import { fingerprintKey, knownHostsStore } from "../known-hosts-store.js";
import { logger } from "../../logger.js";
import { appSettingsStore } from "../app-settings-store.js";
import {
  formatStoredFingerprint,
  keyTypeOf,
  lookupKnownHost,
  openSshFingerprint,
  readOpenSshKnownHosts,
} from "../openssh-known-hosts.js";

import type { JumpHost } from "@shared/ipc-contract";
import type { MessageBoxOptions } from "electron";
import type { ClientChannel, ConnectConfig } from "ssh2";

/** Shows a message box as a sheet on the focused window when there is one. */
async function askUser(options: MessageBoxOptions): Promise<number> {
  let parent: BrowserWindow | null = null;
  try {
    parent = BrowserWindow.getFocusedWindow();
  } catch {
    parent = null; // tests mock electron without BrowserWindow
  }
  const result =
    parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
  return result.response;
}

/**
 * Host key verification. A key Nexus has already trusted for host:port, or
 * one ~/.ssh/known_hosts lists for it, is accepted silently. A host seen for
 * the first time asks the user (key type and SHA256 fingerprint). A key that
 * differs from the one Nexus or OpenSSH recorded shows both fingerprints and
 * warns, since that can mean someone is intercepting the connection.
 */
export async function verifyHostKey(
  host: string,
  port: number,
  key: Buffer,
  /** Called just before a dialog opens — see pauseHandshakeTimeout(). */
  onPrompt?: () => void,
): Promise<boolean> {
  const fingerprint = fingerprintKey(key);
  const stored = await knownHostsStore.get("ssh", host, port);
  if (stored === fingerprint) return true;

  const openssh = lookupKnownHost(await readOpenSshKnownHosts(), host, port || 22, key);
  if (openssh.status === "match") {
    await knownHostsStore.trust("ssh", host, port, fingerprint);
    logger.info("ssh", "Host key matches ~/.ssh/known_hosts; trusting it", { host, port });
    return true;
  }

  const keyType = keyTypeOf(key) ?? "unknown key type";
  const newFingerprint = openSshFingerprint(key);
  const oldFingerprint = stored ? formatStoredFingerprint(stored) : openssh.status === "changed" ? openssh.knownFingerprint : null;

  onPrompt?.();
  if (oldFingerprint) {
    logger.warn("ssh", "Host key mismatch — possible MITM or reinstalled server", { host, port });
    const response = await askUser({
      type: "warning",
      title: "Host Key Changed",
      message: `The host key for ${host}:${port} has changed.`,
      detail:
        `Previously recorded (${stored ? "Nexus" : "~/.ssh/known_hosts"}):\n${oldFingerprint}\n\n` +
        `Now presented (${keyType}):\n${newFingerprint}\n\n` +
        "This could mean the server was reinstalled or its key was rotated — or it could mean someone is " +
        "intercepting your connection. Only continue if you're sure this is expected.",
      buttons: ["Cancel", "Connect Anyway"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1) return false;
    await knownHostsStore.trust("ssh", host, port, fingerprint);
    logger.warn("ssh", "User accepted new host key after mismatch warning", { host, port });
    return true;
  }

  const response = await askUser({
    type: "question",
    title: "Unknown Host",
    message: `Trust ${host}:${port}?`,
    detail:
      `Nexus hasn't connected to this server before. Its ${keyType} key fingerprint is:\n\n${newFingerprint}\n\n` +
      "If you're not sure this is the right server, check the fingerprint with its administrator. " +
      "Connecting trusts this host from now on.",
    buttons: ["Cancel", "Connect"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response !== 1) return false;
  await knownHostsStore.trust("ssh", host, port, fingerprint);
  logger.info("ssh", "User trusted new host key", { host, port });
  return true;
}

// Lives with the sign-in code, which pauses it for auth prompts too.
export { pauseHandshakeTimeout };

/**
 * Connects to a jump/bastion host as a plain ssh2 Client (no SFTP needed
 * there), then opens a direct-tcpip channel through it to the real target.
 * That channel is handed to the target's own connection as `sock`, so the
 * target's SSH handshake tunnels entirely inside the jump host's
 * already-authenticated connection instead of a second real TCP connection.
 */
export async function connectViaJumpHost(
  jump: JumpHost,
  jumpSecret: string | null,
  targetHost: string,
  targetPort: number,
  signIn: SignIn = NO_SIGN_IN,
): Promise<{ client: Client; sock: ClientChannel }> {
  const jumpHostAddr = jump.host;
  const jumpPort = jump.port || 22;
  const client = new Client();
  const config: ConnectConfig = {
    host: jumpHostAddr,
    port: jumpPort,
    username: jump.username,
    readyTimeout: 20_000,
    // Settings › Sessions; 0 turns keepalives off.
    keepaliveInterval: (await appSettingsStore.getPreferences()).sessions.keepaliveSeconds * 1000,
    hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
      verifyHostKey(jumpHostAddr, jumpPort, key, () => pauseHandshakeTimeout(client))
        .then(verify)
        .catch((err) => {
          logger.error("ssh", "Jump host key verification failed", err);
          verify(false);
        });
    },
  };

  const auth = await configureAuth(
    client,
    config,
    {
      role: "jump",
      authType: jump.authType,
      username: jump.username,
      host: jumpHostAddr,
      privateKeyPath: jump.privateKeyPath,
      secret: jumpSecret,
    },
    signIn,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      client.once("ready", resolve);
      client.once("error", reject);
      client.connect(config);
    });
  } catch (err) {
    client.end();
    throw auth.failure ?? err;
  }

  try {
    const sock = await new Promise<ClientChannel>((resolve, reject) => {
      client.forwardOut("127.0.0.1", 0, targetHost, targetPort, (err, stream) => {
        if (err) reject(err);
        else resolve(stream);
      });
    });
    return { client, sock };
  } catch (err) {
    client.end();
    throw err;
  }
}
