/**
 * Retrying stopped transfers, and showing where one went. A retry needs an open session to the transfer's server:
 * the one it ran on, another this window has open, a disconnected tab reconnected in place, or a new tab from the
 * saved connection, in that order. Main checks the server again and then the files (transfer-manager.ts).
 */
import { errorMessage, friendlyFsError } from "@shared/error-message";
import type { TransferResolution } from "@shared/ipc-contract";
import { originAddress, originKey, pickSession } from "@shared/transfer-origin";
import { connectProfile } from "@renderer/connection-manager/connect-store";
import { ipc } from "./ipc";
import { getOpenSessions, setActiveView } from "./open-sessions-store";
import { revealRemoteFolder } from "./remote-cwd-store";
import { reconnectSession } from "./session-actions";
import { isSessionLive } from "./session-status";
import { getAllSessions, getSession } from "./sessions";
import { parentDir, type QueueItem } from "./transfer-store";
import { toast } from "./ui";

/** One reconnect per server at a time, however many of its transfers are retried. */
const opening = new Map<string, Promise<string | null>>();

/** An open session for `item`, connecting if needed. Null when cancelled or impossible, which has been reported. */
function sessionFor(item: QueueItem): Promise<string | null> {
  const key = item.origin ? originKey(item.origin) : item.sessionId;
  let pending = opening.get(key);
  if (!pending) {
    pending = findOrOpenSession(item).finally(() => opening.delete(key));
    opening.set(key, pending);
  }
  return pending;
}

async function findOrOpenSession(item: QueueItem): Promise<string | null> {
  const known = getAllSessions();
  // Main's list, not this window's memory of it, says which are still connected.
  const connected = new Set((await ipc.session.list()).map((s) => s.sessionId));
  const live = pickSession(
    item,
    known.filter((s) => connected.has(s.sessionId) && isSessionLive(s.sessionId)),
  );
  if (live) return live.sessionId;

  const dropped = pickSession(
    item,
    known.filter((s) => !connected.has(s.sessionId)),
  );
  if (dropped) return reconnectSession(dropped.sessionId);

  const profileId = item.origin?.profileId;
  const profile = profileId ? await ipc.connections.get({ id: profileId }) : null;
  if (!profile) {
    toast.error(
      item.origin ? `Connect to ${originAddress(item.origin)} first, then retry.` : "Start this transfer again.",
      { description: "This transfer didn't come from a saved connection, so it can't reconnect by itself." },
    );
    return null;
  }
  const { active } = getOpenSessions();
  const info = await connectProfile(profile);
  if (info) setActiveView(active); // stay where the user pressed Retry
  return info?.sessionId ?? null;
}

/** Queues stopped transfers again from the beginning; `resolution` answers their conflicts. Reports its own failures. */
export async function retryTransfers(items: readonly QueueItem[], resolution?: TransferResolution): Promise<void> {
  const byServer = new Map<string, QueueItem[]>();
  for (const item of items) {
    const key = item.origin ? originKey(item.origin) : item.sessionId;
    const group = byServer.get(key);
    if (group) group.push(item);
    else byServer.set(key, [item]);
  }
  const names = new Map(items.map((item) => [item.transferId, item.name]));
  const failures: string[] = [];
  await Promise.all(
    [...byServer.values()].map(async (group) => {
      try {
        const sessionId = await sessionFor(group[0]);
        if (sessionId === null) return;
        const { failed } = await ipc.transfer.retry({
          transferIds: group.map((item) => item.transferId),
          sessionId,
          resolution,
        });
        for (const f of failed) failures.push(`${names.get(f.transferId)}: ${errorMessage(f.message)}`);
      } catch (err) {
        failures.push(`${group[0].origin?.name ?? group[0].name}: ${friendlyFsError(err).title}`);
      }
    }),
  );
  if (failures.length === 0) return;
  toast.error(failures.length === 1 ? "Couldn't retry" : `Couldn't retry ${failures.length} transfers`, {
    description: failures.slice(0, 5).join("\n"),
  });
}

/** Downloads can always be shown; an uploaded file's folder needs its session open in this window. */
export function canReveal(item: QueueItem): boolean {
  if (item.status !== "done" && item.status !== "conflict") return false;
  return item.direction === "download" || (getSession(item.sessionId) !== undefined && isSessionLive(item.sessionId));
}

export async function revealDestination(item: QueueItem): Promise<void> {
  if (item.direction === "upload") {
    setActiveView(item.sessionId);
    revealRemoteFolder(item.sessionId, parentDir(item.remotePath));
    return;
  }
  try {
    await ipc.transfer.reveal({ localPath: item.localPath });
  } catch (err) {
    toast.error("Couldn't show the file", { description: friendlyFsError(err).title });
  }
}
