/**
 * The New Session / Edit Connection form as data: its state, a reducer, the
 * validation behind its inline errors, and toConnectionInput(), which turns
 * the state into what connections:create/update receive. Pure (no React), so
 * it is unit tested; connection-form.tsx only renders it.
 */
import type { AuthType, ConnectionInput, ConnectionProfileDTO, Protocol } from "@shared/ipc-contract";
import { HAS_FILES, JUMP_CAPABLE, defaultPort, effectiveAuthType, isSshBased } from "@shared/protocols";

/** Radix Select treats "" as "no value" (it shows the placeholder), so "no folder" needs a real value. */
export const NO_FOLDER = "__none__";

export interface SignInState {
  username: string;
  authType: AuthType;
  /** Password or key passphrase; blank keeps a saved one. */
  secret: string;
  privateKeyPath: string;
}

export interface ConnectionFormState {
  name: string;
  protocol: Protocol;
  host: string;
  port: string;
  signIn: SignInState;
  /** A folder id, or NO_FOLDER. */
  folderId: string;
  defaultRemotePath: string;
  /** Comma-separated, as typed. */
  tags: string;
  color: string | null;
  agentForward: boolean;
  x11Forward: boolean;
  onConnectCommand: string;
  jumpEnabled: boolean;
  jumpHost: string;
  jumpPort: string;
  jumpSignIn: SignInState;
}

/** Plain fields set directly; protocol and the sign-in sections have their own actions. */
export type FormPatch = Partial<Omit<ConnectionFormState, "signIn" | "jumpSignIn" | "protocol">>;

export type ConnectionFormAction =
  | { type: "set"; patch: FormPatch }
  | { type: "setProtocol"; protocol: Protocol }
  | { type: "setSignIn"; patch: Partial<SignInState> }
  | { type: "setJumpSignIn"; patch: Partial<SignInState> };

export type FormMode = "new" | "edit" | "duplicate";

export function initialFormState(source?: ConnectionProfileDTO, mode: FormMode = "new"): ConnectionFormState {
  const p = mode === "new" ? undefined : source;
  const protocol = p?.protocol ?? "ssh";
  return {
    name: p ? (mode === "duplicate" ? `${p.name} Copy` : p.name) : "",
    protocol,
    host: p?.host ?? "",
    port: String(p?.port ?? defaultPort(protocol)),
    signIn: {
      username: p?.username ?? "",
      authType: p?.authType ?? "password",
      secret: "",
      privateKeyPath: p?.privateKeyPath ?? "",
    },
    folderId: p?.folderId || NO_FOLDER,
    defaultRemotePath: p?.defaultRemotePath ?? "",
    tags: p?.tags.join(", ") ?? "",
    color: p?.color ?? null,
    agentForward: p?.agentForward ?? false,
    x11Forward: p?.x11Forward ?? false,
    onConnectCommand: p?.onConnectCommand ?? "",
    jumpEnabled: Boolean(p?.jumpHost),
    jumpHost: p?.jumpHost?.host ?? "",
    jumpPort: String(p?.jumpHost?.port ?? 22),
    jumpSignIn: {
      username: p?.jumpHost?.username ?? "",
      authType: p?.jumpHost?.authType ?? "password",
      secret: "",
      privateKeyPath: p?.jumpHost?.privateKeyPath ?? "",
    },
  };
}

export function connectionFormReducer(state: ConnectionFormState, action: ConnectionFormAction): ConnectionFormState {
  switch (action.type) {
    case "set":
      return { ...state, ...action.patch };
    case "setProtocol": {
      if (action.protocol === state.protocol) return state;
      // Follow the protocol's default port unless the user typed their own.
      const port =
        state.port.trim() === "" || state.port === String(defaultPort(state.protocol))
          ? String(defaultPort(action.protocol))
          : state.port;
      // Serial's "host" is a device path and its "port" a baud rate: don't carry them across.
      const leavingOrEnteringSerial = (state.protocol === "serial") !== (action.protocol === "serial");
      return {
        ...state,
        protocol: action.protocol,
        port: leavingOrEnteringSerial ? String(defaultPort(action.protocol)) : port,
        host: leavingOrEnteringSerial ? "" : state.host,
      };
    }
    case "setSignIn":
      return { ...state, signIn: { ...state.signIn, ...action.patch } };
    case "setJumpSignIn":
      return { ...state, jumpSignIn: { ...state.jumpSignIn, ...action.patch } };
  }
}

// ── What the protocol shows ─────────────────────────────────────────────────

export function formFeatures(protocol: Protocol) {
  return {
    sshBased: isSshBased(protocol),
    isSerial: protocol === "serial",
    hasFiles: HAS_FILES.includes(protocol),
    jumpCapable: JUMP_CAPABLE.includes(protocol),
    // Mosh carries no SSH channels after setup, so X11 only works over SSH/SFTP sessions.
    supportsX11: protocol === "ssh" || protocol === "sftp",
  };
}

export function passwordHint(protocol: Protocol): string {
  if (protocol === "telnet") return "Optional. If blank, enter it in the terminal if requested.";
  if (protocol === "vnc") return "Optional. You will be asked if the server requires a password.";
  return "Optional. Leave blank to be asked each time.";
}

// ── Validation ──────────────────────────────────────────────────────────────

export interface ConnectionFormErrors {
  host?: string;
  port?: string;
  username?: string;
  privateKeyPath?: string;
  jumpHost?: string;
  jumpPort?: string;
  jumpUsername?: string;
  jumpPrivateKeyPath?: string;
}

function portProblem(text: string): string | undefined {
  const t = text.trim();
  if (t === "") return undefined; // the protocol's default is used
  if (!/^\d+$/.test(t)) return "Port must be a number";
  const n = Number(t);
  if (n < 1 || n > 65535) return "Port must be 1–65535";
  return undefined;
}

export function validateConnectionForm(state: ConnectionFormState): ConnectionFormErrors {
  const { sshBased, isSerial, jumpCapable } = formFeatures(state.protocol);
  const errors: ConnectionFormErrors = {};
  if (isSerial) {
    if (!state.host.trim()) errors.host = "Choose a device";
    if (!(Number(state.port) > 0)) errors.port = "Choose a speed";
    return errors;
  }
  if (!state.host.trim()) errors.host = "Enter a host name or IP address";
  else if (/\s/.test(state.host.trim())) errors.host = "Host names can't contain spaces";
  const port = portProblem(state.port);
  if (port) errors.port = port;
  // RDP and FTP servers can allow a blank user; SSH needs one.
  if (sshBased && !state.signIn.username.trim()) errors.username = "Enter the user to sign in as";
  if (effectiveAuthType(state.protocol, state.signIn.authType) === "key" && !state.signIn.privateKeyPath.trim()) {
    errors.privateKeyPath = "Choose a private key file";
  }
  if (jumpCapable && state.jumpEnabled) {
    if (!state.jumpHost.trim()) errors.jumpHost = "Enter the jump host";
    const jp = portProblem(state.jumpPort);
    if (jp) errors.jumpPort = jp;
    if (!state.jumpSignIn.username.trim()) errors.jumpUsername = "Enter the jump host user";
    if (state.jumpSignIn.authType === "key" && !state.jumpSignIn.privateKeyPath.trim()) {
      errors.jumpPrivateKeyPath = "Choose a private key file";
    }
  }
  return errors;
}

export function hasErrors(errors: ConnectionFormErrors): boolean {
  return Object.values(errors).some(Boolean);
}

/**
 * Errors worth showing now. Before the first Save only a malformed port is
 * flagged (it's wrong as soon as it's typed); missing fields wait for Save, so
 * a fresh form isn't covered in red.
 */
export function visibleErrors(errors: ConnectionFormErrors, attemptedSave: boolean): ConnectionFormErrors {
  if (attemptedSave) return errors;
  return { port: errors.port, jumpPort: errors.jumpPort };
}

// ── Saving ──────────────────────────────────────────────────────────────────

function parsePort(text: string, fallback: number): number {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

/** The profile connections:create / connections:update receive. Call only when validation passes. */
export function toConnectionInput(state: ConnectionFormState): ConnectionInput {
  const { sshBased, isSerial, hasFiles, jumpCapable, supportsX11 } = formFeatures(state.protocol);
  const host = state.host.trim();
  const authType = effectiveAuthType(state.protocol, state.signIn.authType);
  const jumpAuth = state.jumpSignIn.authType;
  return {
    name: state.name.trim() || (isSerial ? host.replace(/^\/dev\/cu\./, "") : host),
    protocol: state.protocol,
    host,
    port: isSerial ? Number(state.port) || defaultPort("serial") : parsePort(state.port, defaultPort(state.protocol)),
    username: isSerial ? "" : state.signIn.username.trim(),
    authType,
    privateKeyPath: authType === "key" ? state.signIn.privateKeyPath.trim() || null : null,
    folderId: state.folderId === NO_FOLDER || state.folderId === "" ? null : state.folderId,
    defaultRemotePath: hasFiles ? state.defaultRemotePath.trim() || null : null,
    tags: state.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    color: state.color,
    // Blank keeps the saved secret; the SSH agent has none, so a stale password is cleared.
    secret: isSerial ? undefined : authType === "agent" ? null : state.signIn.secret || undefined,
    agentForward: sshBased && state.agentForward,
    x11Forward: supportsX11 && state.x11Forward,
    onConnectCommand: sshBased ? state.onConnectCommand.trim() || null : null,
    jumpHost:
      jumpCapable && state.jumpEnabled
        ? {
            host: state.jumpHost.trim(),
            port: parsePort(state.jumpPort, 22),
            username: state.jumpSignIn.username.trim(),
            authType: jumpAuth,
            privateKeyPath: jumpAuth === "key" ? state.jumpSignIn.privateKeyPath.trim() || null : null,
            secret: jumpAuth === "agent" ? null : state.jumpSignIn.secret || undefined,
          }
        : null,
  };
}
