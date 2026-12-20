/**
 * The AI suggestions endpoint rules, for the Settings field's inline
 * feedback: HTTPS only, except plain HTTP to this Mac (local models such as
 * Ollama or LM Studio). Same rules as main/services/ai-endpoint.ts, which
 * enforces them on save; main could import this file instead of its copy.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `endpoint` can't be used, or null when it's fine. "" (not configured) is fine. */
export function aiEndpointProblem(endpoint: string): string | null {
  const value = endpoint.trim();
  if (value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "That isn't a valid URL";
  }
  if (url.username || url.password) return "The URL can't include a user name or password";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return "Use https:// (plain http:// is only allowed for localhost)";
}
