/**
 * SSH tunnels: the forwards running on an open session, and the tunnels
 * saved on its connection (which start automatically when it connects, if
 * set to). Local (-L), remote (-R) and SOCKS (-D) forwards.
 *
 * With a sessionId it shows both; with only a profileId (no session open) it
 * manages that connection's saved tunnels.
 */
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { PencilIcon, PlayIcon, PlusIcon, SquareIcon, Trash2Icon } from "lucide-react";
import { AlertDialog, Badge, Button, ErrorState, Switch, Text, Tooltip, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { getSession } from "@renderer/lib/sessions";
import { usePortForwards, useSavedForwards } from "@renderer/lib/use-port-forwards";
import { errorMessage } from "@shared/error-message";
import type { PortForwardRule, SavedForwardRule } from "@shared/ipc-contract";
import {
  FORWARD_TYPE_LABEL,
  describeForward,
  draftFromSaved,
  isSameForward,
  toSavedRule,
  toStartRequest,
  type ForwardDraft,
} from "./forward-rules";
import { ForwardEditorDialog, type ForwardEditorResult } from "./forward-editor-dialog";

interface PortForwardPanelProps {
  /** An open SSH session: show its live forwards and allow starting new ones. */
  sessionId?: string;
  /** The connection whose saved tunnels to show; defaults to the session's profile. */
  profileId?: string | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const TYPE_COLOR = { local: "blue", remote: "purple", dynamic: "teal" } as const;

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="px-3 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-tertiary">{children}</h3>
  );
}

function LiveRow({ rule, onStop }: { rule: PortForwardRule; onStop: () => void }) {
  return (
    <div className="flex items-start gap-2 px-3 py-2 border-b border-separator last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <Badge color={TYPE_COLOR[rule.type]} size="small">
            {FORWARD_TYPE_LABEL[rule.type]}
          </Badge>
          {rule.state === "error" ? (
            <Badge color="red" size="small">
              Error
            </Badge>
          ) : rule.state === "starting" ? (
            <Badge color="secondary" size="small">
              Starting
            </Badge>
          ) : (
            <Badge color="green" size="small">
              Listening
            </Badge>
          )}
        </div>
        <Text variant="small" className="tabular-nums truncate select-text">
          {describeForward(rule)}
        </Text>
        {rule.state === "error" && rule.error ? (
          <Text variant="small" className="text-destructive select-text break-words">
            {errorMessage(rule.error)}
          </Text>
        ) : (
          <Text variant="small" color="tertiary" className="tabular-nums">
            {rule.connectionCount} conn · {formatBytes(rule.bytesIn)} in / {formatBytes(rule.bytesOut)} out
          </Text>
        )}
      </div>
      <Tooltip content="Stop">
        <Button variant="transparent" size="small" iconOnly onClick={onStop} aria-label={`Stop ${describeForward(rule)}`}>
          <SquareIcon className="size-3.5 text-secondary" />
        </Button>
      </Tooltip>
    </div>
  );
}

function SavedRow({
  rule,
  running,
  canStart,
  onStart,
  onToggleAutoStart,
  onEdit,
  onDelete,
}: {
  rule: SavedForwardRule;
  running: boolean;
  canStart: boolean;
  onStart: () => void;
  onToggleAutoStart: (on: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const description = describeForward(rule);
  return (
    <div className="flex items-start gap-2 px-3 py-2 border-b border-separator last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <Badge color={TYPE_COLOR[rule.type]} size="small">
            {FORWARD_TYPE_LABEL[rule.type]}
          </Badge>
          {rule.label && <Text variant="small-strong" truncate>{rule.label}</Text>}
          {running && (
            <Badge color="green" size="small">
              Running
            </Badge>
          )}
        </div>
        <Text variant="small" color="secondary" className="tabular-nums truncate select-text">
          {description}
        </Text>
        <label className="flex items-center gap-1.5 pt-0.5 text-xs text-secondary cursor-pointer">
          <Switch size="small" checked={rule.autoStart} onCheckedChange={onToggleAutoStart} />
          Start on connect
        </label>
      </div>
      <div className="flex items-center">
        {canStart && !running && (
          <Tooltip content="Start now">
            <Button variant="transparent" size="small" iconOnly onClick={onStart} aria-label={`Start ${description} now`}>
              <PlayIcon className="size-3.5 text-secondary" />
            </Button>
          </Tooltip>
        )}
        <Tooltip content="Edit">
          <Button variant="transparent" size="small" iconOnly onClick={onEdit} aria-label={`Edit ${description}`}>
            <PencilIcon className="size-3.5 text-secondary" />
          </Button>
        </Tooltip>
        <Tooltip content="Delete">
          <Button variant="transparent" size="small" iconOnly onClick={onDelete} aria-label={`Delete ${description}`}>
            <Trash2Icon className="size-3.5 text-secondary" />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

/** Live forwards for a session; renders nothing extra without one. */
function useLiveForwards(sessionId: string | undefined) {
  // usePortForwards needs a session id; "" lists nothing and matches no updates.
  return usePortForwards(sessionId ?? "");
}

export function PortForwardPanel({ sessionId, profileId: profileIdProp }: PortForwardPanelProps) {
  const profileId = profileIdProp ?? (sessionId ? getSession(sessionId)?.profileId : null) ?? null;
  const live = useLiveForwards(sessionId);
  const { query: savedQuery, saved, saveRule, deleteRule } = useSavedForwards(profileId);
  const connectionsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => ipc.connections.list(),
    enabled: Boolean(profileId),
  });
  const profileName = profileId
    ? (connectionsQuery.data?.profiles.find((p) => p.id === profileId)?.name ?? "this connection")
    : null;

  const [editor, setEditor] = React.useState<{ rule?: SavedForwardRule } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<SavedForwardRule | null>(null);
  const canStart = Boolean(sessionId);
  const rules = sessionId ? live.rules : [];

  async function start(draft: ForwardDraft) {
    if (!sessionId) return;
    await live.startForward(toStartRequest(sessionId, draft));
  }

  async function handleSubmit({ draft, start: startNow, save }: ForwardEditorResult) {
    setBusy(true);
    try {
      if (save && profileId) await saveRule(toSavedRule(profileId, draft, editor?.rule?.id ?? ""));
      if (startNow) await start(draft);
      setEditor(null);
    } catch (err) {
      toast.error(startNow ? "Couldn't start the tunnel" : "Couldn't save the tunnel", {
        description: errorMessage(err),
      });
    } finally {
      setBusy(false);
    }
  }

  async function startSaved(rule: SavedForwardRule) {
    try {
      await start(draftFromSaved(rule));
    } catch (err) {
      toast.error("Couldn't start the tunnel", { description: errorMessage(err) });
    }
  }

  async function stop(id: string) {
    try {
      await live.stopForward(id);
    } catch (err) {
      toast.error("Couldn't stop the tunnel", { description: errorMessage(err) });
    }
  }

  async function toggleAutoStart(rule: SavedForwardRule, autoStart: boolean) {
    try {
      await saveRule({ ...rule, autoStart });
    } catch (err) {
      toast.error("Couldn't save the tunnel", { description: errorMessage(err) });
    }
  }

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-separator shrink-0">
        <Text variant="small" color="secondary" truncate>
          {sessionId ? "Forwards through this session" : profileName ? `Saved on ${profileName}` : "Tunnels"}
        </Text>
        <Button variant="filled" size="small" onClick={() => setEditor({})} disabled={!sessionId && !profileId}>
          <PlusIcon className="size-3.5" />
          New Tunnel
        </Button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {sessionId && (
          <section aria-label="Running tunnels">
            <SectionHeading>Running</SectionHeading>
            {rules.length === 0 ? (
              <p className="px-3 py-2 text-xs text-tertiary">No tunnels running.</p>
            ) : (
              rules.map((rule) => <LiveRow key={rule.id} rule={rule} onStop={() => void stop(rule.id)} />)
            )}
          </section>
        )}

        {profileId && (
          <section aria-label="Saved tunnels">
            <SectionHeading>Saved on {profileName}</SectionHeading>
            {savedQuery.isPending ? (
              <p className="px-3 py-2 text-xs text-tertiary">Loading…</p>
            ) : savedQuery.isError ? (
              <ErrorState
                placement="top"
                className="p-4"
                title="Couldn't load saved tunnels"
                detail={errorMessage(savedQuery.error)}
                onRetry={() => void savedQuery.refetch()}
              />
            ) : saved.length === 0 ? (
              <p className="px-3 py-2 text-xs text-tertiary">
                None yet. Save a tunnel here to have it start whenever {profileName} connects.
              </p>
            ) : (
              saved.map((rule) => (
                <SavedRow
                  key={rule.id}
                  rule={rule}
                  canStart={canStart}
                  running={rules.some((r) => r.state !== "error" && isSameForward(r, rule))}
                  onStart={() => void startSaved(rule)}
                  onToggleAutoStart={(on) => void toggleAutoStart(rule, on)}
                  onEdit={() => setEditor({ rule })}
                  onDelete={() => setDeleteTarget(rule)}
                />
              ))
            )}
          </section>
        )}
      </div>

      <ForwardEditorDialog
        open={editor !== null}
        onOpenChange={(open) => !open && setEditor(null)}
        initial={editor?.rule ? draftFromSaved(editor.rule) : undefined}
        editing={Boolean(editor?.rule)}
        canStart={canStart}
        profileName={profileName}
        busy={busy}
        onSubmit={(result) => void handleSubmit(result)}
      />

      {deleteTarget && (
        <AlertDialog
          open
          onOpenChange={(open) => !open && setDeleteTarget(null)}
          title="Delete this saved tunnel?"
          description={`${deleteTarget.label ? `${deleteTarget.label}: ` : ""}${describeForward(deleteTarget)}`}
          confirmLabel="Delete"
          confirmVariant="destructive"
          onConfirm={() => {
            const id = deleteTarget.id;
            setDeleteTarget(null);
            deleteRule(id).catch((err) =>
              toast.error("Couldn't delete the tunnel", { description: errorMessage(err) }),
            );
          }}
        />
      )}
    </div>
  );
}
