/**
 * Turns an error from an IPC call (or anything thrown) into text fit to show a person.
 *
 * ipcRenderer.invoke wraps main-process errors as
 * "Error invoking remote method 'remote:list': Error: EACCES: permission denied, scandir '/root'",
 * which reads like a crash. errorMessage() strips the wrapper; friendlyFsError() also maps the
 * common Node/SFTP codes to plain words. Pure (no DOM, no Electron), so it is unit tested.
 */

const IPC_WRAPPER = /^Error invoking remote method '[^']+': (?:\w*Error: )?/;

/** The error's own message, without Electron's IPC wrapper. */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  return raw.replace(IPC_WRAPPER, "").trim() || "Something went wrong";
}

export interface FriendlyError {
  /** One short sentence. */
  title: string;
  /** What kind of problem it is, for choosing an icon or a Retry/Reconnect action. */
  kind: "permission" | "not-found" | "disconnected" | "exists" | "busy" | "other";
}

/** Plain-English wording for file and connection errors, falling back to the stripped message. */
export function friendlyFsError(err: unknown): FriendlyError {
  const msg = errorMessage(err);
  if (/EACCES|EPERM|permission denied/i.test(msg))
    return { title: "You don't have permission to do that here.", kind: "permission" };
  if (/ENOENT|no such file/i.test(msg)) return { title: "That file or folder no longer exists.", kind: "not-found" };
  if (/EEXIST|already exists/i.test(msg)) return { title: "Something with that name already exists.", kind: "exists" };
  if (/EBUSY|resource busy/i.test(msg)) return { title: "That file is in use by another program.", kind: "busy" };
  if (
    /Session not found|No active session|not connected|No SFTP|ECONNRESET|socket hang up|Not connected|connection (?:lost|closed)/i.test(
      msg,
    )
  )
    return { title: "The connection was lost. Reconnect to continue.", kind: "disconnected" };
  return { title: msg, kind: "other" };
}
