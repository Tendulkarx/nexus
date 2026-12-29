/**
 * IPC handler for remote content search (grep) — sftp/ssh sessions only, see
 * remote-search.ts.
 */
import { ipcMain } from "electron";

import { asRecord, optNumber, reqString } from "./validate.js";
import { DEFAULT_MAX_RESULTS, searchRemote, searchRemoteNames } from "../services/remote-search.js";
import { sessionManager } from "../services/session-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";

export function registerSearchHandlers(): void {
  const running = new Map<string, AbortController>();

  sessionManager.addTeardownHook((sessionId) => {
    for (const [key, controller] of running) {
      if (key.startsWith(`${sessionId}:`)) controller.abort();
    }
  });

  ipcMain.handle(IPC.remote.search, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "remote:search");
    const sessionId = reqString(obj, "sessionId", "remote:search");
    const path = reqString(obj, "path", "remote:search");
    const query = reqString(obj, "query", "remote:search");
    if (path.length > 8_192) throw new Error("remote:search: path is too long");
    if (query.length > 1_000) throw new Error("remote:search: query is too long");
    const kind = obj.kind === "names" ? "names" : "contents";
    const searchId = typeof obj.searchId === "string" && obj.searchId.length > 0 ? obj.searchId : `${Date.now()}`;
    const maxResults = Math.max(1, Math.min(500, optNumber(obj, "maxResults") ?? DEFAULT_MAX_RESULTS));
    const key = `${sessionId}:${searchId}`;
    const controller = new AbortController();
    running.set(key, controller);
    try {
      if (kind === "names") {
        const session = sessionManager.get(sessionId);
        const result = await searchRemoteNames(session, path, query, maxResults, controller.signal);
        return { matches: [], nameMatches: result.nameMatches, truncated: result.truncated };
      }
      const session = sessionManager.getSsh(sessionId);
      return await searchRemote(session, path, query, maxResults, controller.signal);
    } finally {
      if (running.get(key) === controller) running.delete(key);
    }
  });

  ipcMain.handle(IPC.remote.cancelSearch, async (_e, payload: unknown) => {
    const obj = asRecord(payload, "remote:cancelSearch");
    const sessionId = reqString(obj, "sessionId", "remote:cancelSearch");
    const searchId = reqString(obj, "searchId", "remote:cancelSearch");
    running.get(`${sessionId}:${searchId}`)?.abort();
    return {};
  });
}
