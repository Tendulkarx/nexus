import * as React from "react";
import { RadioGroup, RadioGroupItem, Checkbox, Text, Label, Button, toast } from "@renderer/lib/ui";
import { ArrowUpIcon, ArrowDownIcon, Trash2Icon, AlertTriangleIcon, Loader2Icon, GitCompareIcon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { friendlyFsError } from "@shared/error-message";
import type { SyncActionType, SyncMode, SyncPlanEntry } from "@shared/ipc-contract";
import { cn } from "@renderer/lib/cn";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";

// @codemirror/merge loads only when a diff is opened.
const SyncDiffDialog = React.lazy(() => import("./sync-diff-dialog").then((m) => ({ default: m.SyncDiffDialog })));

interface SyncDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  localRoot: string;
  remoteRoot: string;
}

const MODE_OPTIONS: Array<{ value: SyncMode; label: string; description: string }> = [
  { value: "upload", label: "Upload only", description: "Mirror local → remote" },
  { value: "download", label: "Download only", description: "Mirror remote → local" },
  { value: "two-way", label: "Two-way", description: "Propagate unambiguous changes both ways" },
];

const ACTION_META: Record<SyncActionType, { icon: React.ReactNode; label: string; color: string }> = {
  upload: { icon: <ArrowUpIcon className="size-3.5" />, label: "Upload", color: "text-support-green" },
  download: { icon: <ArrowDownIcon className="size-3.5" />, label: "Download", color: "text-support-blue" },
  "delete-local": { icon: <Trash2Icon className="size-3.5" />, label: "Delete local", color: "text-support-red" },
  "delete-remote": { icon: <Trash2Icon className="size-3.5" />, label: "Delete remote", color: "text-support-red" },
  conflict: { icon: <AlertTriangleIcon className="size-3.5" />, label: "Conflict", color: "text-support-yellow" },
};

function planKey(mode: SyncMode, deleteOrphans: boolean): string {
  return `${mode}|${deleteOrphans}`;
}

function newSyncId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Preview, then run, a folder sync. While a run is going the dialog can't be
 * dismissed (so it never carries on invisibly); its only button is Stop Sync,
 * which cancels the run with sync:cancel (the syncId is ours).
 */
export function SyncDialog({ open, onOpenChange, sessionId, localRoot, remoteRoot }: SyncDialogProps) {
  const [mode, setMode] = React.useState<SyncMode>("upload");
  const [deleteOrphans, setDeleteOrphans] = React.useState(false);
  const [entries, setEntries] = React.useState<SyncPlanEntry[] | null>(null);
  const [previewedKey, setPreviewedKey] = React.useState<string | null>(null);
  const [isPreviewing, setIsPreviewing] = React.useState(false);
  const [runningId, setRunningId] = React.useState<string | null>(null);
  const [isStopping, setIsStopping] = React.useState(false);
  const [progress, setProgress] = React.useState<{ completed: number; total: number } | null>(null);
  const [diffEntry, setDiffEntry] = React.useState<SyncPlanEntry | null>(null);
  const isExecuting = runningId !== null;

  React.useEffect(() => {
    if (!open) {
      setEntries(null);
      setPreviewedKey(null);
      setProgress(null);
      setDiffEntry(null);
    }
  }, [open]);

  React.useEffect(() => {
    if (mode === "two-way" && deleteOrphans) setDeleteOrphans(false);
  }, [mode, deleteOrphans]);

  React.useEffect(() => {
    if (!runningId) return;
    return ipc.sync.onProgress((payload) => {
      if (payload.syncId && payload.syncId !== runningId) return; // another window's run
      setProgress({ completed: payload.completed, total: payload.total });
    });
  }, [runningId]);

  async function handlePreview() {
    setIsPreviewing(true);
    try {
      const result = await ipc.sync.plan({ sessionId, localRoot, remoteRoot, mode, deleteOrphans });
      setEntries(result.entries);
      setPreviewedKey(planKey(mode, deleteOrphans));
    } catch (err) {
      toast.error("Couldn't compare the folders", { description: friendlyFsError(err).title });
    } finally {
      setIsPreviewing(false);
    }
  }

  async function handleConfirm() {
    if (!entries || isExecuting) return;
    const actionable = entries.filter((e) => e.action !== "conflict");
    const syncId = newSyncId();
    setRunningId(syncId);
    setIsStopping(false);
    setProgress({ completed: 0, total: actionable.length });
    try {
      const result = await ipc.sync.execute({ sessionId, localRoot, remoteRoot, entries: actionable, syncId });
      const failures = result.failed
        .slice(0, 5)
        .map((f) => `${f.relPath}: ${friendlyFsError(f.message).title}`)
        .concat(result.failed.length > 5 ? [`…and ${result.failed.length - 5} more`] : [])
        .join("\n");
      if (result.canceled) {
        toast.message(`Sync stopped — ${result.completed} of ${result.total} actions done`, {
          description: failures || undefined,
        });
      } else if (result.failed.length === 0) {
        toast.success(`Sync complete — ${result.completed} of ${result.total} actions`);
      } else {
        toast.error(`Sync finished: ${result.completed} of ${result.total} actions done`, {
          description: failures,
          duration: 15_000,
        });
      }
      onOpenChange(false);
    } catch (err) {
      toast.error("The sync failed", { description: friendlyFsError(err).title });
    } finally {
      setRunningId(null);
      setIsStopping(false);
    }
  }

  async function handleStop() {
    if (!runningId) return;
    setIsStopping(true);
    try {
      await ipc.sync.cancel({ syncId: runningId });
    } catch (err) {
      setIsStopping(false);
      toast.error("Couldn't stop the sync", { description: friendlyFsError(err).title });
    }
  }

  const isStale = previewedKey !== planKey(mode, deleteOrphans);
  const actionableCount = entries?.filter((e) => e.action !== "conflict").length ?? 0;
  const conflictCount = entries?.filter((e) => e.action === "conflict").length ?? 0;
  const confirmDisabled = !entries || isStale || isExecuting || actionableCount === 0;

  return (
    <>
      <PaneDialog
        open={open}
        onOpenChange={(next) => {
          if (!isExecuting) onOpenChange(next);
        }}
        dismissible={!isExecuting}
        title="Synchronize Folder"
        size="large"
        footer={
          isExecuting ? (
            <Button variant="filled" onClick={() => void handleStop()} disabled={isStopping}>
              {isStopping ? "Stopping…" : "Stop Sync"}
            </Button>
          ) : (
            <>
              <PaneDialogClose asChild>
                <Button variant="filled">Cancel</Button>
              </PaneDialogClose>
              <Button variant="accent" disabled={confirmDisabled} onClick={() => void handleConfirm()}>
                {`Sync ${actionableCount || ""}`.trim()}
              </Button>
            </>
          )
        }
      >
        <div className="px-4 py-3 flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <Text variant="small-strong" color="secondary">
                Local
              </Text>
              <Text variant="small" className="block font-mono break-all select-text">
                {localRoot}
              </Text>
            </div>
            <div>
              <Text variant="small-strong" color="secondary">
                Remote
              </Text>
              <Text variant="small" className="block font-mono break-all select-text">
                {remoteRoot}
              </Text>
            </div>
          </div>

          <div>
            <Text variant="small-strong" color="secondary" className="block mb-2">
              Mode
            </Text>
            <RadioGroup
              value={mode}
              disabled={isExecuting}
              onValueChange={(value) => {
                setMode(value as SyncMode);
                setEntries(null);
              }}
            >
              {MODE_OPTIONS.map((option) => (
                <Label key={option.value} className="items-start gap-2 cursor-pointer">
                  <RadioGroupItem value={option.value} className="mt-0.5" />
                  <span className="flex flex-col">
                    <Text variant="small-strong">{option.label}</Text>
                    <Text variant="small" color="tertiary">
                      {option.description}
                    </Text>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          </div>

          <Label className="cursor-pointer">
            <Checkbox
              checked={deleteOrphans}
              disabled={mode === "two-way" || isExecuting}
              onCheckedChange={(checked) => {
                setDeleteOrphans(checked === true);
                setEntries(null);
              }}
            />
            <span>
              Delete files that only exist on the other side (mirror completely)
              {mode === "two-way" && " — not available for two-way sync"}
            </span>
          </Label>

          <div className="flex items-center gap-2">
            <Button variant="filled" onClick={() => void handlePreview()} disabled={isPreviewing || isExecuting}>
              {isPreviewing ? "Comparing…" : "Preview Changes"}
            </Button>
            {entries && !isStale && (
              <Text variant="small" color="tertiary">
                {actionableCount} action{actionableCount === 1 ? "" : "s"}
                {conflictCount > 0 && `, ${conflictCount} conflict${conflictCount === 1 ? "" : "s"} (skipped)`}
              </Text>
            )}
          </div>

          <div className="border border-separator rounded-medium max-h-64 overflow-y-auto">
            {!entries ? (
              <div className="flex items-center justify-center h-24">
                <Text variant="small" color="tertiary">
                  Preview a plan to see what would change.
                </Text>
              </div>
            ) : entries.length === 0 ? (
              <div className="flex items-center justify-center h-24">
                <Text variant="small" color="tertiary">
                  Nothing to do — both sides already match.
                </Text>
              </div>
            ) : (
              entries.map((entry) => {
                const meta = ACTION_META[entry.action];
                return (
                  <div
                    key={entry.relPath}
                    className="flex items-center gap-2 px-3 py-1.5 border-b border-separator last:border-b-0"
                  >
                    <span className={cn("shrink-0", meta.color)}>{meta.icon}</span>
                    <Text variant="small" className={cn("shrink-0 w-24", meta.color)}>
                      {meta.label}
                    </Text>
                    <Text variant="small" truncate className="flex-1 min-w-0 font-mono">
                      {entry.relPath}
                    </Text>
                    <Text variant="small" color="tertiary" className="shrink-0">
                      {entry.detail}
                    </Text>
                    {entry.canDiff && (
                      <Button
                        variant="transparent"
                        size="small"
                        iconOnly
                        aria-label={`View diff for ${entry.relPath}`}
                        className="shrink-0"
                        onClick={() => setDiffEntry(entry)}
                      >
                        <GitCompareIcon className="size-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {isExecuting && progress && (
            <div className="flex flex-col gap-1.5" aria-live="polite">
              <div className="flex items-center gap-2">
                <Loader2Icon className="size-3.5 animate-spin text-accent" aria-hidden="true" />
                <Text variant="small" color="tertiary">
                  {isStopping ? "Stopping after the current files…" : "Syncing"} {progress.completed} of{" "}
                  {progress.total}
                </Text>
              </div>
              <div className="h-1 rounded-pill bg-control overflow-hidden">
                <div
                  className="h-full bg-accent rounded-pill transition-all duration-300"
                  style={{ width: `${progress.total > 0 ? (progress.completed / progress.total) * 100 : 0}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </PaneDialog>

      {diffEntry && (
        <React.Suspense fallback={null}>
          <SyncDiffDialog
            sessionId={sessionId}
            localRoot={localRoot}
            remoteRoot={remoteRoot}
            entry={diffEntry}
            onClose={() => setDiffEntry(null)}
          />
        </React.Suspense>
      )}
    </>
  );
}
