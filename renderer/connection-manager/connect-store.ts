/**
 * The one connect flow for saved and ad-hoc connections, shared by the
 * connection list, the Sessions sidebar (via CONNECT_PROFILE_EVENT), the
 * command palette and Quick Connect:
 *
 * 1. Ask for a password first only when needsPasswordPrompt() says so (a
 *    password profile with none saved, not VNC/Telnet/serial, not key/agent).
 * 2. Connect, open the session's tab.
 * 3. On failure, one plain-English toast (describeConnectFailure) that stays
 *    until dismissed, with Edit when the fix is in the connection's settings.
 *
 * State lives at module level (useSyncExternalStore) so every caller sees
 * the same "connecting…" spinners and the password prompt is drawn once, by
 * PasswordPromptHost inside ConnectionManagerView, which is always mounted
 * in the main window.
 */
import type { ConnectionInput, ConnectionProfileDTO, SessionInfo } from "@shared/ipc-contract";
import { needsPasswordPrompt } from "@shared/protocols";
import { ipc } from "@renderer/lib/ipc";
import { setSession } from "@renderer/lib/sessions";
import { addOpenSession, setActiveView } from "@renderer/lib/open-sessions-store";
import { describeConnectFailure } from "@renderer/lib/connect-error";
import { toast } from "@renderer/lib/ui";

export interface PasswordRequest {
  id: number;
  profile: Pick<ConnectionProfileDTO, "id" | "name" | "host" | "username">;
  resolve: (password: string | null) => void;
}

interface ConnectState {
  /** Profile ids (or "inline:<host>" for Quick Connect) with a connect in flight. */
  connecting: ReadonlySet<string>;
  /** Waiting password prompts; the first is shown. */
  passwordRequests: readonly PasswordRequest[];
}

let state: ConnectState = { connecting: new Set(), passwordRequests: [] };
const listeners = new Set<() => void>();
let nextRequestId = 1;

function update(patch: Partial<ConnectState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function subscribeConnect(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getConnectState(): ConnectState {
  return state;
}

function setConnecting(key: string, on: boolean) {
  const next = new Set(state.connecting);
  if (on) next.add(key);
  else next.delete(key);
  update({ connecting: next });
}

/** Asks for a password through PasswordPromptHost; null when the user cancels. */
export function requestPassword(profile: PasswordRequest["profile"]): Promise<string | null> {
  return new Promise((resolve) => {
    const request: PasswordRequest = {
      id: nextRequestId++,
      profile,
      resolve: (password) => {
        update({ passwordRequests: state.passwordRequests.filter((r) => r.id !== request.id) });
        resolve(password);
      },
    };
    update({ passwordRequests: [...state.passwordRequests, request] });
  });
}

// ── "Edit" from a failure toast ─────────────────────────────────────────────

const editListeners = new Set<(profileId: string) => void>();

/** ConnectionManagerView registers here to open its editor for a profile. */
export function onEditProfileRequest(listener: (profileId: string) => void): () => void {
  editListeners.add(listener);
  return () => editListeners.delete(listener);
}

function requestEdit(profileId: string) {
  setActiveView("connections");
  for (const l of editListeners) l(profileId);
}

function openSession(info: SessionInfo) {
  setSession(info);
  addOpenSession(info.sessionId);
}

/** One notice per server, so trying again replaces the last failure instead of piling another on top. */
function failureToastId(
  { name, host, port }: Pick<ConnectionProfileDTO, "name" | "host" | "port">,
  profileId?: string,
) {
  return `connect-failed:${profileId ?? `${name}@${host}:${port}`}`;
}

function reportFailure(
  err: unknown,
  profile: Pick<ConnectionProfileDTO, "name" | "host" | "port" | "authType">,
  profileId?: string,
) {
  const failure = describeConnectFailure(err, profile);
  if (failure.cancelled) return;
  // Stays until dismissed: a sign-in failure is easy to miss otherwise, and looks like nothing happened.
  toast.error(failure.title, {
    id: failureToastId(profile, profileId),
    description: failure.hint,
    duration: Infinity,
    action: failure.suggestEdit && profileId ? { label: "Edit", onClick: () => requestEdit(profileId) } : undefined,
  });
}

/** Connects a saved profile. Resolves to the new session, or null if cancelled or failed (already reported). */
export async function connectProfile(
  profile: ConnectionProfileDTO,
  options: { secret?: string; beforeOpen?: (info: SessionInfo) => void } = {},
): Promise<SessionInfo | null> {
  if (state.connecting.has(profile.id)) return null;
  let secret = options.secret;
  if (!secret && needsPasswordPrompt(profile)) {
    const answer = await requestPassword(profile);
    if (answer === null) return null;
    secret = answer;
  }
  setConnecting(profile.id, true);
  try {
    const info = await ipc.session.connect({ profileId: profile.id, secret: secret || undefined });
    toast.dismiss(failureToastId(profile, profile.id));
    try {
      options.beforeOpen?.(info);
    } catch (error) {
      await ipc.session.disconnect({ sessionId: info.sessionId }).catch(() => {});
      throw error;
    }
    openSession(info);
    return info;
  } catch (err) {
    reportFailure(err, profile, profile.id);
    return null;
  } finally {
    setConnecting(profile.id, false);
  }
}

/** Connects an unsaved profile (Quick Connect). A blank password is left to main, which asks if the server wants one. */
export async function connectInline(input: ConnectionInput, password?: string): Promise<SessionInfo | null> {
  const key = `inline:${input.protocol}:${input.username}@${input.host}:${input.port}`;
  if (state.connecting.has(key)) return null;
  setConnecting(key, true);
  try {
    const info = await ipc.session.connect({
      inlineProfile: { ...input, secret: password || undefined },
      secret: password || undefined,
    });
    toast.dismiss(failureToastId(input));
    openSession(info);
    return info;
  } catch (err) {
    reportFailure(err, input);
    return null;
  } finally {
    setConnecting(key, false);
  }
}
