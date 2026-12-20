/**
 * The one dialog around ConnectionForm, in its three modes: New Session,
 * Edit Connection and Duplicate Connection.
 */
import { Dialog } from "@renderer/lib/ui";
import type { ConnectionProfileDTO, Folder } from "@shared/ipc-contract";
import { ConnectionForm } from "./connection-form";

export type EditorTarget =
  | { mode: "new" }
  | { mode: "edit"; profile: ConnectionProfileDTO }
  | { mode: "duplicate"; profile: ConnectionProfileDTO };

const TITLES = { new: "New Session", edit: "Edit Connection", duplicate: "Duplicate Connection" } as const;

interface ConnectionEditorDialogProps {
  /** null = closed. */
  target: EditorTarget | null;
  folders: Folder[];
  onClose: () => void;
  /** After a save. `connect` is true for "Save & Connect". */
  onSaved: (profile: ConnectionProfileDTO, mode: EditorTarget["mode"], connect: boolean) => void;
}

export function ConnectionEditorDialog({ target, folders, onClose, onSaved }: ConnectionEditorDialogProps) {
  if (!target) return null;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={TITLES[target.mode]} size="medium">
      <ConnectionForm
        // A fresh form for each profile opened.
        key={target.mode === "new" ? "new" : `${target.mode}:${target.profile.id}`}
        editProfile={target.mode === "edit" ? target.profile : undefined}
        duplicateFrom={target.mode === "duplicate" ? target.profile : undefined}
        folders={folders}
        onSave={(profile, { connect }) => onSaved(profile, target.mode, connect)}
        onCancel={onClose}
      />
    </Dialog>
  );
}
