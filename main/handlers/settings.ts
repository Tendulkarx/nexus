/**
 * IPC handlers for app-level settings (opt-in AI terminal suggestions,
 * native-notifications toggle) and the completion call itself.
 */
import { ipcMain } from "electron";

import { asRecord, reqString } from "./validate.js";
import { suggestCommand } from "../services/ai-completion-service.js";
import { aiEndpointProblem } from "../services/ai-endpoint.js";
import { appSettingsStore } from "../services/app-settings-store.js";
import { emitToRenderer } from "../services/ipc-emitter.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { AiSuggestConfig, AiSuggestConfigInput, AiSuggestResult } from "@shared/ipc-contract";

export function registerSettingsHandlers(): void {
  ipcMain.handle(IPC.settings.getAiSuggestConfig, async (): Promise<AiSuggestConfig> => {
    return appSettingsStore.getAiSuggestConfig();
  });

  ipcMain.handle(IPC.settings.setAiSuggestConfig, async (_e, payload: unknown): Promise<AiSuggestConfig> => {
    const obj = asRecord(payload, "settings:setAiSuggestConfig");
    const configObj = asRecord(obj.config, "settings:setAiSuggestConfig");
    const config: AiSuggestConfigInput = {
      enabled: Boolean(configObj.enabled),
      endpoint: typeof configObj.endpoint === "string" ? configObj.endpoint.trim() : "",
      model: typeof configObj.model === "string" ? configObj.model : "",
      apiKey: typeof configObj.apiKey === "string" || configObj.apiKey === null ? configObj.apiKey : undefined,
    };
    // https only (http just for localhost); appSettingsStore enforces it too.
    const problem = aiEndpointProblem(config.endpoint);
    if (problem) throw new Error(problem);
    return appSettingsStore.setAiSuggestConfig(config);
  });

  ipcMain.handle(IPC.preferences.get, async () => appSettingsStore.getPreferences());

  ipcMain.handle(IPC.preferences.update, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "preferences:update");
    // Validation happens in applyPreferencesPatch: anything malformed falls back to the current value.
    const next = await appSettingsStore.updatePreferences(obj.patch);
    emitToRenderer(IPC.preferences.changed, next);
    return next;
  });

  ipcMain.handle(IPC.settings.getNotificationsEnabled, async (): Promise<boolean> => {
    return appSettingsStore.getNotificationsEnabled();
  });

  ipcMain.handle(IPC.settings.setNotificationsEnabled, async (_e, payload: unknown): Promise<boolean> => {
    const obj = asRecord(payload, "settings:setNotificationsEnabled");
    return appSettingsStore.setNotificationsEnabled(Boolean(obj.enabled));
  });

  ipcMain.handle(IPC.ai.suggest, async (_e, payload: unknown): Promise<AiSuggestResult> => {
    const obj = asRecord(payload, "ai:suggest");
    const partialCommand = reqString(obj, "partialCommand", "ai:suggest");
    const recentHistory = Array.isArray(obj.recentHistory)
      ? obj.recentHistory.filter((line): line is string => typeof line === "string").slice(-50)
      : [];
    const suggestion = await suggestCommand(partialCommand, recentHistory);
    return { suggestion };
  });
}
