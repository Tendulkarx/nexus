/**
 * Pending interactive sign-in prompts (auth:prompt → auth:respond).
 *
 * A connect that needs something only the user knows — a keyboard-interactive
 * challenge (MFA/OTP code), or a password that isn't saved — asks here. The
 * prompt goes to one window only, the one that started the connect, and only
 * that window's auth:respond is accepted for it. A prompt fails with "Sign-in
 * cancelled" when the user cancels or that window closes, reloads or crashes,
 * and with a timeout after 120 s.
 *
 * No Electron import: targets are anything webContents-shaped, so this is
 * tested with plain EventEmitters.
 */
import { randomUUID } from "crypto";

import { logger } from "../logger.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { AuthPromptEvent, AuthRespondRequest } from "@shared/ipc-contract";

/** The window a prompt is shown in (a WebContents in the app). */
export interface PromptTarget {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export type AuthPromptRequest = Omit<AuthPromptEvent, "promptId">;

export interface AuthAnswer {
  answers: string[];
  /** The user ticked "remember" (only acted on for a lone password prompt of a saved password profile). */
  remember: boolean;
}

export const SIGN_IN_CANCELLED = "Sign-in cancelled";
export const AUTH_PROMPT_TIMEOUT_MS = 120_000;

interface Pending {
  targetId: number;
  promptCount: number;
  settle: (result: { answer: AuthAnswer } | { error: Error }) => void;
}

interface NavigationDetails {
  isMainFrame?: boolean;
  isSameDocument?: boolean;
}

export class AuthPromptRegistry {
  private pending = new Map<string, Pending>();

  constructor(
    private readonly timeoutMs = AUTH_PROMPT_TIMEOUT_MS,
    private readonly newId: () => string = randomUUID,
  ) {}

  /** Number of prompts waiting for an answer. */
  get size(): number {
    return this.pending.size;
  }

  /**
   * Shows a prompt in `target` and resolves with the user's answers. Rejects
   * with "Sign-in cancelled…" on cancel or when the window goes away, and on
   * timeout. A null or closed target rejects at once (there is nobody to ask).
   */
  ask(target: PromptTarget | null, request: AuthPromptRequest): Promise<AuthAnswer> {
    if (!target || target.isDestroyed()) {
      return Promise.reject(
        new Error(`${SIGN_IN_CANCELLED}: there is no window to ask for ${request.sessionLabel}'s sign-in`),
      );
    }
    const promptId = this.newId();
    return new Promise<AuthAnswer>((resolve, reject) => {
      const onGone = () => settle({ error: new Error(`${SIGN_IN_CANCELLED}: the window was closed`) });
      const onNavigate = (details: NavigationDetails) => {
        if (details?.isMainFrame && !details.isSameDocument) onGone();
      };
      const timer = setTimeout(() => {
        settle({
          error: new Error(`Sign-in timed out: no answer within ${Math.round(this.timeoutMs / 1000)} seconds`),
        });
      }, this.timeoutMs);

      let settled = false;
      const settle = (result: { answer: AuthAnswer } | { error: Error }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(promptId);
        target.removeListener("destroyed", onGone);
        target.removeListener("render-process-gone", onGone);
        target.removeListener("did-start-navigation", onNavigate);
        if ("answer" in result) resolve(result.answer);
        else reject(result.error);
      };

      this.pending.set(promptId, { targetId: target.id, promptCount: request.prompts.length, settle });
      target.once("destroyed", onGone);
      target.on("render-process-gone", onGone);
      target.on("did-start-navigation", onNavigate);
      try {
        target.send(IPC.auth.prompt, { promptId, ...request } satisfies AuthPromptEvent);
      } catch (err) {
        logger.warn("auth-prompts", "Couldn't send the sign-in prompt", err);
        onGone();
      }
    });
  }

  /**
   * Applies an auth:respond from window `senderId`. Throws for a prompt that
   * isn't waiting any more, one that belongs to another window, or the wrong
   * number of answers (that last one leaves the prompt waiting).
   */
  respond(senderId: number, response: AuthRespondRequest): void {
    const pending = this.pending.get(response.promptId);
    if (!pending) throw new Error("This sign-in prompt is no longer waiting for an answer");
    if (pending.targetId !== senderId) throw new Error("This sign-in prompt belongs to another window");
    if (response.answers === null) {
      pending.settle({ error: new Error(SIGN_IN_CANCELLED) });
      return;
    }
    if (response.answers.length !== pending.promptCount) {
      throw new Error(`Expected ${pending.promptCount} answer(s), got ${response.answers.length}`);
    }
    pending.settle({ answer: { answers: response.answers, remember: response.remember === true } });
  }

  /** Cancels every waiting prompt (quit). */
  cancelAll(): void {
    for (const pending of [...this.pending.values()]) pending.settle({ error: new Error(SIGN_IN_CANCELLED) });
  }
}

export const authPrompts = new AuthPromptRegistry();
