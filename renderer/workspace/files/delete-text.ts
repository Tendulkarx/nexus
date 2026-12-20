/**
 * Wording for deleting files: the one confirmation every delete goes through
 * and the report afterwards. Local deletes go to the Bin (main uses
 * shell.trashItem); remote deletes are permanent, and the text says so.
 * Pure, so it's unit tested.
 */

export interface DeleteTarget {
  name: string;
  isDir: boolean;
}

/** How many names the confirmation lists before "and N more". */
export const NAMED_IN_CONFIRMATION = 3;

function itemsLabel(items: readonly DeleteTarget[]): string {
  if (items.length === 1) return `“${items[0].name}”`;
  return `${items.length} items`;
}

function nameList(items: readonly DeleteTarget[]): string {
  const shown = items.slice(0, NAMED_IN_CONFIRMATION).map((i) => `• ${i.name}${i.isDir ? "/" : ""}`);
  const more = items.length - shown.length;
  if (more > 0) shown.push(`…and ${more} more`);
  return shown.join("\n");
}

export interface DeleteConfirmation {
  title: string;
  description: string;
  confirmLabel: string;
}

export function deleteConfirmation(
  mode: "local" | "remote",
  items: readonly DeleteTarget[],
  hostLabel?: string,
): DeleteConfirmation {
  const what = itemsLabel(items);
  const list = items.length > 1 ? `${nameList(items)}\n\n` : "";
  if (mode === "local") {
    const folderNote = items.length === 1 && items[0].isDir ? " The folder and everything in it go to the Bin." : "";
    return {
      title: `Move ${what} to the Bin?`,
      description: `${list}You can put ${items.length === 1 ? "it" : "them"} back from the Bin in Finder.${folderNote}`,
      confirmLabel: "Move to Bin",
    };
  }
  const from = hostLabel ? ` from ${hostLabel}` : "";
  const folderNote = items.some((i) => i.isDir) ? " Folders are deleted with everything in them." : "";
  return {
    title: `Delete ${what}${from}?`,
    description: `${list}This can't be undone.${folderNote}`,
    confirmLabel: "Delete",
  };
}

export interface DeleteFailure {
  name: string;
  message: string;
}

/**
 * The report after a delete, or null when everything went (the list
 * refreshing is the feedback). Never claims more than actually went.
 */
export function deleteReport(
  mode: "local" | "remote",
  total: number,
  failures: readonly DeleteFailure[],
): { title: string; description: string } | null {
  if (failures.length === 0) return null;
  const done = total - failures.length;
  const verb = mode === "local" ? "Moved" : "Deleted";
  const title =
    total === 1
      ? `Couldn't ${mode === "local" ? "move" : "delete"} “${failures[0].name}”`
      : `${verb} ${done} of ${total} items${mode === "local" ? " to the Bin" : ""}`;
  const description = failures
    .slice(0, 5)
    .map((f) => (total === 1 ? f.message : `${f.name}: ${f.message}`))
    .concat(failures.length > 5 ? [`…and ${failures.length - 5} more`] : [])
    .join("\n");
  return { title, description };
}
