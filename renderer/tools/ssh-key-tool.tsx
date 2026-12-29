import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRoundIcon, PlusIcon, TrashIcon, UploadIcon } from "lucide-react";
import { AlertDialog, Badge, Button, Dialog, Field as FormField, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import type { SshKey, SshKeyType } from "@shared/ipc-contract";
import { ToolLayout, EmptyResults } from "./tool-layout";
import { cleanIpcError } from "./use-scan";

function KeyDialog({
  mode,
  key,
  onClose,
  onDone,
}: {
  mode: "generate" | "import";
  key?: SshKey;
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = React.useState(key?.name ?? "");
  const [type, setType] = React.useState<SshKeyType>("ed25519");
  const [passphrase, setPassphrase] = React.useState("");
  const [comment, setComment] = React.useState("");
  const [tags, setTags] = React.useState("");
  const [sourcePath, setSourcePath] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function chooseFile() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Import private SSH key",
      buttonLabel: "Import",
      properties: ["openFile"],
    });
    if (!result.canceled && result.filePaths[0]) setSourcePath(result.filePaths[0]);
  }

  async function submit() {
    setBusy(true);
    try {
      const tagList = tags.split(",").map((tag) => tag.trim()).filter(Boolean);
      if (mode === "generate") {
        await ipc.tools.sshKeysGenerate({
          name: name.trim(),
          type,
          bits: type === "rsa" ? 3072 : undefined,
          comment: comment.trim(),
          passphrase: passphrase || undefined,
          tags: tagList,
        });
        toast.success("SSH key generated");
      } else {
        await ipc.tools.sshKeysImport({
          sourcePath,
          name: name.trim(),
          passphrase: passphrase || undefined,
          tags: tagList,
        });
        toast.success("SSH key imported");
      }
      onDone();
      onClose();
    } catch (err) {
      toast.error(mode === "generate" ? "Couldn't generate SSH key" : "Couldn't import SSH key", {
        description: cleanIpcError(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      setBusy(false);
    }
  }

  const valid = name.trim().length > 0 && (mode === "generate" || sourcePath.length > 0);
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={mode === "generate" ? "Generate SSH key" : "Import SSH key"}
      description={mode === "generate" ? "Nexus creates the key with ssh-keygen and stores it under ~/.ssh/nexus." : "Nexus validates and copies the private key into ~/.ssh/nexus."}
      size="medium"
      confirmLabel={mode === "generate" ? "Generate" : "Import"}
      confirmDisabled={!valid || busy}
      onConfirm={submit}
    >
      <div className="flex flex-col gap-3 px-4 py-3">
        {mode === "import" && (
          <FormField label="Private key file">
            <div className="flex gap-2">
              <Input value={sourcePath} readOnly placeholder="Choose a private key…" className="flex-1" />
              <Button type="button" variant="filled" onClick={chooseFile}>Choose…</Button>
            </div>
          </FormField>
        )}
        <FormField label="Name">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="work-laptop" />
        </FormField>
        {mode === "generate" && (
          <>
            <FormField label="Key type">
              <Select value={type} onValueChange={(value) => setType(value as SshKeyType)}>
                <SelectTrigger aria-label="Key type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ed25519">Ed25519</SelectItem>
                  <SelectItem value="rsa">RSA 3072</SelectItem>
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Comment">
              <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Optional ssh-keygen comment" />
            </FormField>
          </>
        )}
        <FormField label="Passphrase" description="Optional. Stored encrypted in Nexus's credential vault; never shown in this list.">
          <Input type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="new-password" />
        </FormField>
        <FormField label="Tags" description="Comma-separated, for example work, deploy">
          <Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="work, deploy" />
        </FormField>
      </div>
    </Dialog>
  );
}

function EditKeyDialog({ sshKey, onClose, onDone }: { sshKey: SshKey; onClose: () => void; onDone: () => void }) {
  const [name, setName] = React.useState(sshKey.name);
  const [tags, setTags] = React.useState(sshKey.tags.join(", "));
  const [busy, setBusy] = React.useState(false);

  async function submit() {
    setBusy(true);
    try {
      await ipc.tools.sshKeysUpdate({
        id: sshKey.id,
        name: name.trim(),
        tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
      });
      toast.success("SSH key updated");
      onDone();
      onClose();
    } catch (err) {
      toast.error("Couldn't update SSH key", { description: cleanIpcError(err instanceof Error ? err.message : String(err)) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="Edit SSH key" confirmLabel="Save" confirmDisabled={!name.trim() || busy} onConfirm={submit}>
      <div className="flex flex-col gap-3 px-4 py-3">
        <FormField label="Name"><Input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></FormField>
        <FormField label="Tags"><Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="work, deploy" /></FormField>
      </div>
    </Dialog>
  );
}

export function SshKeyTool({ isVisible }: { isVisible: boolean }) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["ssh-keys"], queryFn: () => ipc.tools.sshKeysList(), enabled: isVisible });
  const [dialog, setDialog] = React.useState<"generate" | "import" | null>(null);
  const [editing, setEditing] = React.useState<SshKey | null>(null);
  const [deleting, setDeleting] = React.useState<SshKey | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["ssh-keys"] });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => ipc.tools.sshKeysDelete({ id }),
    onSuccess: () => {
      toast.success("SSH key deleted");
      setDeleting(null);
      refresh();
    },
    onError: (err) => toast.error("Couldn't delete SSH key", { description: cleanIpcError(err instanceof Error ? err.message : String(err)) }),
  });

  return (
    <ToolLayout
      title="SSH keys"
      description="Managed private keys are stored in ~/.ssh/nexus with mode 0600."
      form={
        <>
          <Button variant="accent" onClick={() => setDialog("generate")}><PlusIcon className="size-3.5" />Generate</Button>
          <Button variant="filled" onClick={() => setDialog("import")}><UploadIcon className="size-3.5" />Import</Button>
        </>
      }
      status={query.isError ? cleanIpcError(query.error instanceof Error ? query.error.message : String(query.error)) : undefined}
    >
      {query.data?.length === 0 ? (
        <EmptyResults>Generate or import a key to use in SSH, SFTP and jump-host connections.</EmptyResults>
      ) : (
        <div className="divide-y divide-separator">
          {query.data?.map((key) => (
            <div key={key.id} className="flex items-center gap-3 px-5 py-3">
              <KeyRoundIcon className="size-5 shrink-0 text-support-purple" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-primary">{key.name}</span>
                  {key.tags.map((tag) => <Badge key={tag} size="small">{tag}</Badge>)}
                  {key.hasPassphrase && <Badge color="yellow" size="small">Encrypted</Badge>}
                </div>
                <div className="truncate font-mono text-xs text-secondary">{key.fingerprint}</div>
                <div className="truncate text-xs text-tertiary">{key.privateKeyPath}</div>
              </div>
              <Button variant="filled" size="small" onClick={() => setEditing(key)}>Edit</Button>
              <Button variant="destructive" size="small" iconOnly aria-label={`Delete ${key.name}`} onClick={() => setDeleting(key)}><TrashIcon className="size-3.5" /></Button>
            </div>
          ))}
        </div>
      )}
      {dialog && <KeyDialog mode={dialog} onClose={() => setDialog(null)} onDone={refresh} />}
      {editing && <EditKeyDialog sshKey={editing} onClose={() => setEditing(null)} onDone={refresh} />}
      {deleting && (
        <AlertDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          title={`Delete ${deleting.name}?`}
          description="This removes the managed private and public key files. Connections that use this key may stop signing in."
          confirmLabel="Delete"
          confirmVariant="destructive"
          onConfirm={() => deleteMutation.mutate(deleting.id)}
        />
      )}
    </ToolLayout>
  );
}
