/**
 * auth:respond — the user's answer to an auth:prompt (see services/auth-prompts.ts).
 * Accepted only from the window the prompt was sent to.
 */
import { ipcMain } from "electron";

import { asRecord, reqString } from "./validate.js";
import { authPrompts } from "../services/auth-prompts.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";

export function registerAuthHandlers(): void {
  ipcMain.handle(IPC.auth.respond, async (event, payload: unknown) => {
    const obj = asRecord(payload, "auth:respond");
    const promptId = reqString(obj, "promptId", "auth:respond");
    let answers: string[] | null;
    if (obj.answers === null || obj.answers === undefined) {
      answers = null;
    } else if (Array.isArray(obj.answers) && obj.answers.every((a) => typeof a === "string")) {
      answers = obj.answers as string[];
    } else {
      throw new Error("auth:respond: answers must be a list of strings, or null to cancel");
    }
    authPrompts.respond(event.sender.id, { promptId, answers, remember: obj.remember === true });
    return { ok: true as const };
  });
}
