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

export const UNFINISHED_TRANSFERS_NOTE = "Unfinished transfers are kept as paused; retrying starts them from the beginning.";

/** "2 files have changes that aren't saved to the server.", or null. Asked even when quit confirmation is off. */
export function unsavedWarning(files: number): string | null {
  if (files <= 0) return null;
  return files === 1
    ? "1 file has changes that aren't saved to the server."
    : `${files} files have changes that aren't saved to the server.`;
}

/**
 * Asks about what quitting would lose, then commits to it. Things can change while the question is open, so `commit`
 * must refuse (having done nothing) if there's more to lose than was `seen`; then the question is asked again.
 */
export async function confirmLoss<T>(steps: {
  look: () => T | Promise<T>;
  ask: (seen: T, again: boolean) => Promise<boolean>;
  commit: (seen: T) => boolean;
}): Promise<boolean> {
  for (let again = false; ; again = true) {
    const seen = await steps.look();
    if (!(await steps.ask(seen, again))) return false;
    if (steps.commit(seen)) return true;
  }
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
