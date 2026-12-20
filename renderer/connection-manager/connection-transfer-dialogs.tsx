/**
 * Export Connections, Import Connections and New Folder: the connection
 * list's smaller dialogs. Each is a form dialog, so Return confirms.
 */
import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, Dialog, Field, Input, Label, Text, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";

const plural = (n: number) => `${n} connection${n === 1 ? "" : "s"}`;

// ── Export ──────────────────────────────────────────────────────────────────

export function ExportConnectionsDialog({
  open,
  onOpenChange,
  profiles,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profiles: ConnectionProfileDTO[];
}) {
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [includeSecrets, setIncludeSecrets] = React.useState(false);
  const [password, setPassword] = React.useState("");

  // Each time it opens: everything selected, no secrets.
  React.useEffect(() => {
    if (!open) return;
    setSelected(new Set(profiles.map((p) => p.id)));
    setIncludeSecrets(false);
    setPassword("");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only on open, not when the list refreshes
  }, [open]);

  const exportMutation = useMutation({
    mutationFn: async () => {
      const result = await window.nexusAPI.dialog.showSaveDialog({
        title: "Export Connections",
        defaultPath: "nexus-connections.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (result.canceled || !result.filePath) return null;
      return ipc.connections.export({
        filePath: result.filePath,
        profileIds: [...selected],
        includeSecrets,
        password: includeSecrets ? password : undefined,
      });
    },
    onSuccess: (result) => {
      if (!result) return;
      onOpenChange(false);
      toast.success(`Exported ${plural(result.profileCount)}`);
    },
    onError: (err) => toast.error("Couldn't export", { description: errorMessage(err) }),
  });

  const allSelected = selected.size === profiles.length;
  const needsPassword = includeSecrets && !password;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Export Connections"
      description="Saves the chosen connections to a JSON file you can import on another Mac."
      size="medium"
      form
      confirmLabel={exportMutation.isPending ? "Exporting…" : "Export…"}
      confirmDisabled={selected.size === 0 || needsPassword || exportMutation.isPending}
      onConfirm={() => exportMutation.mutate()}
    >
      <div className="px-4 py-3 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <Text variant="small" color="secondary">
            {selected.size} of {profiles.length} selected
          </Text>
          <Button
            variant="transparent"
            size="small"
            className="text-accent"
            onClick={() => setSelected(allSelected ? new Set() : new Set(profiles.map((p) => p.id)))}
          >
            {allSelected ? "Deselect All" : "Select All"}
          </Button>
        </div>
        <div className="max-h-48 overflow-y-auto flex flex-col gap-1.5 border border-field rounded-medium p-2">
          {profiles.map((p) => (
            <Label key={p.id} className="cursor-pointer">
              <Checkbox
                checked={selected.has(p.id)}
                onCheckedChange={(checked) =>
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (checked === true) next.add(p.id);
                    else next.delete(p.id);
                    return next;
                  })
                }
              />
              <span className="truncate">
                {p.name} <span className="text-tertiary">({p.host})</span>
              </span>
            </Label>
          ))}
        </div>
        <Label className="cursor-pointer">
          <Checkbox checked={includeSecrets} onCheckedChange={(checked) => setIncludeSecrets(checked === true)} />
          Include saved passwords (protected by an export password)
        </Label>
        {includeSecrets && (
          <Field
            label="Export password"
            description="Needed again to import the passwords from this file."
            orientation="horizontal"
          >
            <Input
              type="password"
              autoComplete="new-password"
              placeholder="Required"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        )}
      </div>
    </Dialog>
  );
}

// ── Import ──────────────────────────────────────────────────────────────────

export function ImportConnectionsDialog({ filePath, onClose }: { filePath: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [password, setPassword] = React.useState("");
  React.useEffect(() => setPassword(""), [filePath]);

  const importMutation = useMutation({
    mutationFn: (path: string) => ipc.connections.import({ filePath: path, password: password || undefined }),
    onSuccess: (result) => {
      onClose();
      void qc.invalidateQueries({ queryKey: ["connections"] });
      toast.success(`Imported ${plural(result.profileCount)}`);
    },
    onError: (err) => toast.error("Couldn't import", { description: errorMessage(err) }),
  });

  if (!filePath) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Import Connections"
      description={<span className="select-text break-all">{filePath}</span>}
      size="small"
      form
      confirmLabel={importMutation.isPending ? "Importing…" : "Import"}
      confirmDisabled={importMutation.isPending}
      onConfirm={() => importMutation.mutate(filePath)}
    >
      <div className="px-4 py-3">
        <Field label="Password" description="Only needed if this file's passwords were protected.">
          <Input
            autoFocus
            type="password"
            autoComplete="off"
            placeholder="Optional"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

// ── New folder ──────────────────────────────────────────────────────────────

export function NewFolderDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const qc = useQueryClient();
  const [name, setName] = React.useState("");
  React.useEffect(() => {
    if (open) setName("");
  }, [open]);

  const createMutation = useMutation({
    mutationFn: (folderName: string) => ipc.folders.create({ name: folderName }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["connections"] });
      onOpenChange(false);
    },
    onError: (err) => toast.error("Couldn't create the folder", { description: errorMessage(err) }),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New Folder"
      size="small"
      form
      confirmLabel="Create"
      confirmDisabled={!name.trim() || createMutation.isPending}
      onConfirm={() => createMutation.mutate(name.trim())}
    >
      <div className="px-4 py-3">
        <Field label="Name" className="py-0">
          <Input autoFocus placeholder="Folder name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}
