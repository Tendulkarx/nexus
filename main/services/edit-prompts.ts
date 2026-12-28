/**
 * Native dialogs for the external-editor round trip (edit-manager.ts). They're
 * native because the user is in another app when a save needs an answer, and
 * the session's tab may already be closed.
 */
import * as fs from "fs";
import * as path from "path";

import { dialog, shell } from "electron";

import type { KeptEdit } from "./edit-manager.js";
import type { EditConflict } from "@shared/ipc-contract";

export interface EditPrompts {
  /** Resolves true only if the user chose to overwrite. */
  confirmOverwrite(name: string, remotePath: string, conflict: EditConflict): Promise<boolean>;
  /** The connection ended with changes that never reached the server; `keptPath` is their copy, or its folder. */
  reportKept(name: string, keptPath: string): void;
}

/** Pure wording, tested. */
export function overwriteMessage(name: string, conflict: EditConflict): { message: string; button: string } {
  switch (conflict.reason) {
    case "changed":
      return { message: `“${name}” changed on the server since you opened it.`, button: "Overwrite" };
    case "missing":
      return { message: `“${name}” is no longer on the server.`, button: "Save Anyway" };
    case "unverified":
      return { message: `Nexus couldn't check whether “${name}” changed on the server.`, button: "Overwrite Anyway" };
  }
}

/** The editor may have finished renaming the copy while the dialog was open; its folder is still there then. */
function showKept(keptPath: string): void {
  shell.showItemInFolder(fs.existsSync(keptPath) ? keptPath : path.dirname(keptPath));
}

export const nativeEditPrompts: EditPrompts = {
  async confirmOverwrite(name, remotePath, conflict) {
    const { message, button } = overwriteMessage(name, conflict);
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message,
      detail: `${remotePath}\n\nIf you cancel, nothing is uploaded. Your version stays in your editor, and saving there again asks again.${
        conflict.detail ? `\n\n${conflict.detail}` : ""
      }`,
      buttons: ["Cancel", button],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return response === 1;
  },

  reportKept(name, keptPath) {
    void dialog
      .showMessageBox({
        type: "warning",
        message: `Your changes to “${name}” weren't saved to the server.`,
        detail: `Nexus stopped watching the file, so saving it again won't upload it. Your copy is here:\n${keptPath}`,
        buttons: ["OK", "Show in Finder"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      .then(({ response }) => {
        if (response === 1) showKept(keptPath);
      });
  },
};

export function keptOnQuitMessage(kept: readonly KeptEdit[]): { message: string; detail: string } {
  const one = kept.length === 1;
  return {
    message: one
      ? `Your latest changes to “${kept[0]!.name}” weren't saved to the server.`
      : `Your latest changes to ${kept.length} files weren't saved to the server.`,
    detail: `Nexus quit before they were uploaded, so ${one ? "your copy was" : "your copies were"} kept:\n${kept.map((edit) => edit.path).join("\n")}`,
  };
}

/** Says which copies quitting left behind. Resolves once it's been read. */
export async function reportKeptOnQuit(kept: readonly KeptEdit[]): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: "warning",
    ...keptOnQuitMessage(kept),
    buttons: ["OK", "Show in Finder"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response === 1) for (const edit of kept) showKept(edit.path);
}
