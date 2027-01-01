import type { FsEntry } from "@shared/ipc-contract";
import type { DiffFile } from "@renderer/tools/tool-tabs";

export type ComparePaneSide = "local" | "remote";

/** Allows either two files in the local pane or one file selected in each pane (local goes on the left). */
export function compareRequest(
  active: FsEntry[],
  side: ComparePaneSide,
  opposite: FsEntry[],
  sessionId: string,
): [DiffFile, DiffFile] | null {
  if (side === "local" && active.length === 2 && active.every((entry) => !entry.isDir)) {
    return [{ path: active[0].path }, { path: active[1].path }];
  }
  if (active.length !== 1 || active[0].isDir || opposite.length !== 1 || opposite[0].isDir) return null;

  const local = side === "local" ? active[0] : opposite[0];
  const remote = side === "local" ? opposite[0] : active[0];
  return [{ path: local.path }, { path: remote.path, sessionId }];
}
