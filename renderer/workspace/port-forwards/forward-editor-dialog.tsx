/**
 * New / Edit Tunnel: one form for a live forward on the current session and
 * for a rule saved on the connection. Rules come from forward-rules.ts.
 */
import * as React from "react";
import { Checkbox, Dialog, Field, Input, Label, SegmentedControl } from "@renderer/lib/ui";
import type { PortForwardType } from "@shared/ipc-contract";
import {
  EMPTY_DRAFT,
  FORWARD_TYPE_LABEL,
  needsDestination,
  validateForwardDraft,
  type ForwardDraft,
} from "./forward-rules";

const TYPE_HELP: Record<PortForwardType, string> = {
  local: "Listens on this Mac and forwards each connection through the server to the destination.",
  remote: "Asks the server to listen and forwards each connection back to the destination from this Mac.",
  dynamic: "A SOCKS proxy on this Mac: point a browser or app at it to reach anything the server can.",
};

export interface ForwardEditorResult {
  draft: ForwardDraft;
  /** Start it on the open session now. */
  start: boolean;
  /** Save it on the connection. */
  save: boolean;
}

interface ForwardEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Editing a saved rule (Save only), or creating one. */
  initial?: ForwardDraft;
  editing?: boolean;
  /** A live session is open, so the tunnel can start now. */
  canStart: boolean;
  /** The connection's name, when the tunnel can be saved on it. */
  profileName: string | null;
  busy: boolean;
  onSubmit: (result: ForwardEditorResult) => void;
}

export function ForwardEditorDialog({
  open,
  onOpenChange,
  initial,
  editing = false,
  canStart,
  profileName,
  busy,
  onSubmit,
}: ForwardEditorDialogProps) {
  const [draft, setDraft] = React.useState<ForwardDraft>(initial ?? EMPTY_DRAFT);
  const [save, setSave] = React.useState(editing || !canStart);
  const [attempted, setAttempted] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setDraft(initial ?? EMPTY_DRAFT);
    setSave(editing || !canStart);
    setAttempted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset each time it opens
  }, [open]);

  const errors = attempted ? validateForwardDraft(draft) : {};
  const set = (patch: Partial<ForwardDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const saving = editing || (save && profileName !== null);
  const starting = !editing && canStart;
  const confirmLabel = editing ? "Save" : starting && saving ? "Save & Start" : starting ? "Start" : "Save";

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? "Edit Tunnel" : "New Tunnel"}
      description={TYPE_HELP[draft.type]}
      size="small"
      form
      confirmLabel={busy ? "Working…" : confirmLabel}
      confirmDisabled={busy}
      onConfirm={() => {
        setAttempted(true);
        if (Object.keys(validateForwardDraft(draft)).length > 0) return;
        onSubmit({ draft, start: starting, save: saving });
      }}
    >
      <div className="flex flex-col px-4 py-2">
        <Field label="Type">
          <SegmentedControl
            aria-label="Tunnel type"
            value={draft.type}
            onValueChange={(type) => set({ type })}
            options={(["local", "remote", "dynamic"] as const).map((t) => ({ value: t, label: FORWARD_TYPE_LABEL[t] }))}
          />
        </Field>
        <div className="grid grid-cols-[minmax(0,1fr)_88px] gap-2 py-2">
          <Field label={draft.type === "remote" ? "Listen on server" : "Listen on"} className="py-0">
            <Input
              placeholder="127.0.0.1"
              spellCheck={false}
              value={draft.srcHost}
              onChange={(e) => set({ srcHost: e.target.value })}
            />
          </Field>
          <Field label="Port" className="py-0" error={errors.srcPort}>
            <Input
              autoFocus
              inputMode="numeric"
              placeholder={draft.type === "dynamic" ? "1080" : "8080"}
              value={draft.srcPort}
              aria-invalid={Boolean(errors.srcPort)}
              onChange={(e) => set({ srcPort: e.target.value })}
            />
          </Field>
        </div>
        {needsDestination(draft.type) && (
          <div className="grid grid-cols-[minmax(0,1fr)_88px] gap-2 py-2">
            <Field label="Forward to" className="py-0" error={errors.dstHost}>
              <Input
                placeholder={draft.type === "remote" ? "localhost" : "db.internal"}
                spellCheck={false}
                value={draft.dstHost}
                aria-invalid={Boolean(errors.dstHost)}
                onChange={(e) => set({ dstHost: e.target.value })}
              />
            </Field>
            <Field label="Port" className="py-0" error={errors.dstPort}>
              <Input
                inputMode="numeric"
                placeholder="80"
                value={draft.dstPort}
                aria-invalid={Boolean(errors.dstPort)}
                onChange={(e) => set({ dstPort: e.target.value })}
              />
            </Field>
          </div>
        )}
        {profileName !== null && (
          <>
            {!editing && canStart && (
              <Label className="cursor-pointer py-1.5 text-primary">
                <Checkbox checked={save} onCheckedChange={(v) => setSave(v === true)} />
                Save on {profileName}
              </Label>
            )}
            {saving && (
              <>
                <Field label="Name" description="Optional, e.g. Postgres or Admin UI.">
                  <Input value={draft.label} onChange={(e) => set({ label: e.target.value })} />
                </Field>
                <Label className="cursor-pointer py-1.5 text-primary">
                  <Checkbox checked={draft.autoStart} onCheckedChange={(v) => set({ autoStart: v === true })} />
                  Start automatically when {profileName} connects
                </Label>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
