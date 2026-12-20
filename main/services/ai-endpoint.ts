/**
 * Rules for the user-supplied AI suggestions endpoint, which receives the
 * user's API key and their typed commands: HTTPS only, except plain HTTP to
 * this Mac (local models such as Ollama or LM Studio).
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `endpoint` can't be used, or null when it's fine. "" (not configured) is fine. */
export function aiEndpointProblem(endpoint: string): string | null {
  if (endpoint === "") return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "The AI endpoint isn't a valid URL";
  }
  if (url.username || url.password) return "The AI endpoint can't include a user name or password";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return "The AI endpoint must use https:// (plain http:// is only allowed for localhost)";
}

/** The endpoint's origin, or null when it has none (unset or invalid). */
export function aiEndpointOrigin(endpoint: string): string | null {
  try {
    return endpoint ? new URL(endpoint).origin : null;
  } catch {
    return null;
  }
}
