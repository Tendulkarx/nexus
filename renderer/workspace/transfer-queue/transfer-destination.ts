/** Where a transfer lands, named in its row: the file pane it goes to may be hidden. Pure, tested. */
import type { QueueItem } from "@renderer/lib/transfer-store";
import { parentPath } from "@renderer/workspace/files/last-folders";

type Target = Pick<QueueItem, "direction" | "localPath" | "remotePath">;

const targetOf = (item: Target) => (item.direction === "upload" ? item.remotePath : item.localPath);

export function destinationFolder(item: Target): string {
  return parentPath(targetOf(item));
}

/** The folder a folder transfer was put in, from its files. */
export function groupDestination(name: string, items: readonly Target[]): string | null {
  if (items.length === 0) return null;
  let common = destinationFolder(items[0]).split("/");
  for (const item of items) {
    const parts = destinationFolder(item).split("/");
    let same = 0;
    while (same < common.length && common[same] === parts[same]) same++;
    common = common.slice(0, same);
  }
  const folder = common.lastIndexOf(name);
  return (folder > 0 ? common.slice(0, folder) : common).join("/") || "/";
}

/** The last part of a folder path, or "/" for the root. */
export function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "/";
}
