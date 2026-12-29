import type { Folder } from "@shared/ipc-contract";

/** Distinguish imported nested folders without losing orphaned or cyclic entries. */
export function folderLabel(folder: Folder, folders: readonly Folder[]): string {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const names: string[] = [];
  const visited = new Set<string>();
  let current: Folder | undefined = folder;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return names.join(" / ");
}
