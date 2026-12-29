import * as React from "react";
import {
  RadioGroup,
  RadioGroupItem,
  Checkbox,
  SegmentedControl,
  Text,
  Label,
  Button,
  toast,
  AlertDialog,
} from "@renderer/lib/ui";
import { ArrowUpIcon, ArrowDownIcon, Trash2Icon, AlertTriangleIcon, Loader2Icon, GitCompareIcon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { friendlyFsError } from "@shared/error-message";
import type { SyncActionType, SyncExecuteResult, SyncMode, SyncPlanEntry, SyncResolution } from "@shared/ipc-contract";
import { cn } from "@renderer/lib/cn";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";
import {
  choiceFor,
  countDestructive,
  countPlan,
  describeSide,
  keptLocalNote,
  leftoverRows,
  resultHeadline,
  reviewedEntries,
  selectedEntries,
  type LeftoverRow,
  type SyncChoices,
} from "./sync-review";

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
  { value: "two-way", label: "Two-way", description: "Copy new files both ways; you decide where both sides differ" },
];

const ACTION_META: Record<SyncActionType, { icon: React.ReactNode; label: string; color: string }> = {
  upload: { icon: <ArrowUpIcon className="size-3.5" />, label: "Upload", color: "text-support-green" },
  download: { icon: <ArrowDownIcon className="size-3.5" />, label: "Download", color: "text-support-blue" },
  "delete-local": { icon: <Trash2Icon className="size-3.5" />, label: "Delete local", color: "text-support-red" },
  "delete-remote": { icon: <Trash2Icon className="size-3.5" />, label: "Delete remote", color: "text-support-red" },
  conflict: { icon: <AlertTriangleIcon className="size-3.5" />, label: "Conflict", color: "text-support-yellow" },
};

const CHOICE_OPTIONS: Array<{ value: SyncResolution; label: string }> = [
  { value: "local", label: "Local" },
  { value: "remote", label: "Remote" },
  { value: "skip", label: "Skip" },
];

const LEFTOVER_META: Record<LeftoverRow["status"], { label: string; color: string }> = {
  failed: { label: "Failed", color: "text-support-red" },
  changed: { label: "Not applied", color: "text-support-yellow" },
  skipped: { label: "Skipped", color: "text-tertiary" },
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
 * Preview, then run, a folder sync. Conflicts are skipped unless the user picks
 * a side for each. A run that left anything undone keeps the dialog open and
 * lists it all; a new preview is needed before running again. While a run is
 * going the dialog can't be dismissed (so it never carries on invisibly); its
 * only button is Stop Sync, which cancels the run with sync:cancel (the syncId
 * is ours).
 */
export function SyncDialog({ open, onOpenChange, sessionId, localRoot, remoteRoot }: SyncDialogProps) {
  const [mode, setMode] = React.useState<SyncMode>("upload");
  const [deleteOrphans, setDeleteOrphans] = React.useState(false);
  const [entries, setEntries] = React.useState<SyncPlanEntry[] | null>(null);
  const [keptLocal, setKeptLocal] = React.useState(0);
  const [previewedKey, setPreviewedKey] = React.useState<string | null>(null);
  const [isPreviewing, setIsPreviewing] = React.useState(false);
  const [runningId, setRunningId] = React.useState<string | null>(null);
  const [isStopping, setIsStopping] = React.useState(false);
  const [progress, setProgress] = React.useState<{ completed: number; total: number } | null>(null);
  const [diffEntry, setDiffEntry] = React.useState<SyncPlanEntry | null>(null);
  const [choices, setChoices] = React.useState<SyncChoices>(new Map());
  const [result, setResult] = React.useState<SyncExecuteResult | null>(null);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [confirmOverwrite, setConfirmOverwrite] = React.useState(false);
  const isExecuting = runningId !== null;

  React.useEffect(() => {
    if (!open) {
      setEntries(null);
      setPreviewedKey(null);
      setProgress(null);
      setDiffEntry(null);
      setChoices(new Map());
      setResult(null);
      setSelected(new Set());
      setConfirmOverwrite(false);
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
      const plan = await ipc.sync.plan({ sessionId, localRoot, remoteRoot, mode, deleteOrphans });
      setEntries(plan.entries);
      setSelected(new Set(plan.entries.map((entry) => entry.relPath)));
      setKeptLocal(plan.keptLocal ?? 0);
      setChoices(new Map());
      setResult(null);
      setPreviewedKey(planKey(mode, deleteOrphans));
    } catch (err) {
      toast.error("Couldn't compare the folders", { description: friendlyFsError(err).title });
    } finally {
      setIsPreviewing(false);
    }
  }

  async function handleConfirm() {
    if (!entries || isExecuting) return;
    setConfirmOverwrite(false);
    const selectedPlan = selectedEntries(entries, selected);
    if (selectedPlan.length === 0) return;
    const syncId = newSyncId();
    setRunningId(syncId);
    setIsStopping(false);
    setProgress({ completed: 0, total: countPlan(entries, choices).actions });
    try {
      const outcome = await ipc.sync.execute({
        sessionId,
        localRoot,
        remoteRoot,
        entries: reviewedEntries(selectedPlan, choices),
        syncId,
      });
      if (outcome.failed.length > 0 || outcome.skipped.length > 0) {
        setResult(outcome);
        setEntries(null);
        return;
      }
      toast.success(`Sync complete — ${outcome.completed} of ${outcome.total} actions`);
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
  const visibleEntries = entries ? selectedEntries(entries, selected) : [];
  const { actions: actionableCount, skipped: skippedCount } = countPlan(visibleEntries, choices);
  const confirmDisabled = !entries || isStale || isPreviewing || isExecuting || actionableCount === 0;
  const overwriteCount = countDestructive(visibleEntries, choices);

  function requestConfirm() {
    if (confirmDisabled) return;
    if (overwriteCount > 0) setConfirmOverwrite(true);
    else void handleConfirm();
  }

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
                <Button variant="filled">{result ? "Close" : "Cancel"}</Button>
              </PaneDialogClose>
              <Button variant="accent" disabled={confirmDisabled} onClick={requestConfirm}>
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
                setResult(null);
                setSelected(new Set());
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
                setResult(null);
                setSelected(new Set());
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
                {skippedCount > 0 && `, ${skippedCount} conflict${skippedCount === 1 ? "" : "s"} skipped`}
              </Text>
            )}
          </div>

          {entries && !isStale && entries.length > 0 && (
            <div className="flex items-center gap-2">
              <Button
                variant="transparent"
                size="small"
                disabled={isExecuting}
                onClick={() => setSelected(new Set(entries.map((entry) => entry.relPath)))}
              >
                Select all
              </Button>
              <Button variant="transparent" size="small" disabled={isExecuting} onClick={() => setSelected(new Set())}>
                Clear
              </Button>
              <Text variant="small" color="tertiary">
                {selected.size} of {entries.length} selected
              </Text>
            </div>
          )}

          {entries && !isStale && keptLocal > 0 && (
            <Text variant="small" color="secondary" role="note">
              {keptLocalNote(keptLocal)}
            </Text>
          )}

          <div className="border border-separator rounded-medium max-h-64 overflow-y-auto">
            {result ? (
              <SyncLeftovers result={result} />
            ) : !entries ? (
              <div className="flex items-center justify-center h-24">
                <Text variant="small" color="tertiary">
                  Preview a plan to see what would change.
                </Text>
              </div>
            ) : entries.length === 0 ? (
              <div className="flex items-center justify-center h-24">
                <Text variant="small" color="tertiary">
                  {keptLocal > 0 ? "Nothing to copy." : "Nothing to do — both sides already match."}
                </Text>
              </div>
            ) : (
              entries.map((entry) => {
                const meta = ACTION_META[entry.action];
                const isConflict = entry.action === "conflict";
                return (
                  <div
                    key={entry.relPath}
                    className="flex items-center gap-2 px-3 py-1.5 border-b border-separator last:border-b-0"
                  >
                    <Checkbox
                      checked={selected.has(entry.relPath)}
                      disabled={isExecuting}
                      aria-label={`Select ${entry.relPath}`}
                      onCheckedChange={(checked) =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (checked === true) next.add(entry.relPath);
                          else next.delete(entry.relPath);
                          return next;
                        })
                      }
                    />
                    <span className={cn("shrink-0", meta.color)}>{meta.icon}</span>
                    <Text variant="small" className={cn("shrink-0 w-24", meta.color)}>
                      {meta.label}
                    </Text>
                    <div className="flex-1 min-w-0 flex flex-col">
                      <Text variant="small" truncate className="font-mono">
                        {entry.relPath}
                      </Text>
                      {isConflict && (
                        <Text variant="small" color="tertiary">
                          Local: {describeSide(entry.local)}
                          <br />
                          Remote: {describeSide(entry.remote)}
                        </Text>
                      )}
                    </div>
                    {isConflict ? (
                      <SegmentedControl
                        size="small"
                        className="shrink-0"
                        aria-label={`Which copy of ${entry.relPath} to keep`}
                        value={choiceFor(choices, entry.relPath)}
                        disabled={isExecuting}
                        onValueChange={(choice) => setChoices((prev) => new Map(prev).set(entry.relPath, choice))}
                        options={CHOICE_OPTIONS}
                      />
                    ) : (
                      <Text variant="small" color="tertiary" className="shrink-0">
                        {entry.detail}
                      </Text>
                    )}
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
                  className="h-full bg-accent-fill rounded-pill transition-all duration-300"
                  style={{ width: `${progress.total > 0 ? (progress.completed / progress.total) * 100 : 0}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </PaneDialog>

      <AlertDialog
        open={confirmOverwrite}
        onOpenChange={setConfirmOverwrite}
        title={overwriteCount === 1 ? "Replace or delete 1 item?" : `Replace or delete ${overwriteCount} items?`}
        description={
          "Review is complete, but selected operations may replace or delete existing files. Nothing is changed unless you confirm."
        }
        confirmLabel="Confirm Sync"
        confirmVariant="destructive"
        onConfirm={() => void handleConfirm()}
      />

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

/** Everything a run didn't carry out, and why. */
function SyncLeftovers({ result }: { result: SyncExecuteResult }) {
  return (
    <div role="status">
      <Text variant="small-strong" className="block px-3 py-2 border-b border-separator">
        {resultHeadline(result)}
      </Text>
      {leftoverRows(result).map((row, index) => (
        <div
          key={`${index}:${row.relPath}`}
          className="flex items-start gap-2 px-3 py-1.5 border-b border-separator last:border-b-0"
        >
          <Text variant="small" className={cn("shrink-0 w-24", LEFTOVER_META[row.status].color)}>
            {LEFTOVER_META[row.status].label}
          </Text>
          <div className="flex-1 min-w-0 flex flex-col">
            <Text variant="small" className="font-mono break-all select-text">
              {row.relPath}
            </Text>
            <Text variant="small" color="tertiary">
              {row.message}
            </Text>
          </div>
        </div>
      ))}
    </div>
  );
}
