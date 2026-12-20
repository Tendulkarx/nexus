/**
 * Pure pieces of the quit flow in main/index.ts: the confirmation wording
 * and a timeout so a hung cleanup step can't stop the app from quitting.
 */

/** "2 sessions are open and 1 transfer is running.", or null when there's nothing to warn about. */
export function quitWarning(sessions: number, transfers: number): string | null {
  const parts: string[] = [];
  if (sessions > 0) parts.push(sessions === 1 ? "1 session is open" : `${sessions} sessions are open`);
  if (transfers > 0) parts.push(transfers === 1 ? "1 transfer is running" : `${transfers} transfers are running`);
  return parts.length ? `${parts.join(" and ")}.` : null;
}

/** Resolves with `work`'s result, or with "timeout" once `ms` passes — whichever comes first. Never rejects. */
export async function settleWithin<T>(work: Promise<T>, ms: number): Promise<T | "timeout" | "failed"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([work.catch((): "failed" => "failed"), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
