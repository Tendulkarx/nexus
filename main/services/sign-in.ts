/**
 * Builds the SignIn a connect uses to reach the user: prompts go through the
 * auth-prompts registry to one window, and "remember" saves a typed password
 * on the saved profile (an ad-hoc quick connect has nothing to save to).
 */
import { logger } from "../logger.js";

import { authPrompts, type PromptTarget } from "./auth-prompts.js";
import { connectionStore } from "./connection-store.js";
import { connectionSyncService } from "./connection-sync-service.js";

import type { SignInFactory } from "./sessions/ssh-auth.js";

export function signInFactoryFor(profileId: string | undefined): SignInFactory {
  return (target: PromptTarget | null) => ({
    ask: target ? (request) => authPrompts.ask(target, request) : null,
    remember: profileId
      ? async (role, password) => {
          await connectionStore.rememberPassword(profileId, role, password);
          connectionSyncService.notifyLocalChange();
          logger.info("sign-in", "Saved the password typed at sign-in", { profileId, role });
        }
      : null,
  });
}
