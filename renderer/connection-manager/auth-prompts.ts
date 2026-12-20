/**
 * Rules for main's interactive sign-in prompts (auth:prompt): pure, so they're
 * unit tested. AuthPromptHost draws them.
 */
import type { AuthPromptEvent, AuthRespondRequest } from "@shared/ipc-contract";

/** Prompts waiting for an answer, oldest first; the first is shown. */
export type AuthPromptQueue = readonly AuthPromptEvent[];

export function enqueuePrompt(queue: AuthPromptQueue, prompt: AuthPromptEvent): AuthPromptQueue {
  // Main never reuses an id, but a duplicate delivery shouldn't show twice.
  return queue.some((p) => p.promptId === prompt.promptId) ? queue : [...queue, prompt];
}

export function removePrompt(queue: AuthPromptQueue, promptId: string): AuthPromptQueue {
  return queue.filter((p) => p.promptId !== promptId);
}

/** "Remember password" only makes sense for a lone hidden prompt (a password, not an OTP code list). */
export function canRememberAnswer(prompt: AuthPromptEvent): boolean {
  return prompt.prompts.length === 1 && !prompt.prompts[0]!.echo;
}

/** Dialog title: "Sign in to deploy@web-1". */
export function authPromptTitle(prompt: AuthPromptEvent): string {
  return `Sign in to ${prompt.sessionLabel || "server"}`;
}

/**
 * The server's own title and instructions, as one block, without repeating
 * what the dialog title already says. Empty when the server sent nothing.
 */
export function authPromptMessage(prompt: AuthPromptEvent): string {
  return [prompt.title.trim(), prompt.instructions.trim()].filter(Boolean).join("\n");
}

/** A field label from the server's prompt text: "Verification code: " → "Verification code". */
export function promptLabel(text: string): string {
  return text.trim().replace(/:\s*$/, "") || "Response";
}

export function buildAuthResponse(
  prompt: AuthPromptEvent,
  answers: readonly string[] | null,
  remember: boolean,
): AuthRespondRequest {
  if (answers === null) return { promptId: prompt.promptId, answers: null };
  const filled = prompt.prompts.map((_, i) => answers[i] ?? "");
  return {
    promptId: prompt.promptId,
    answers: filled,
    ...(remember && canRememberAnswer(prompt) ? { remember: true } : {}),
  };
}
