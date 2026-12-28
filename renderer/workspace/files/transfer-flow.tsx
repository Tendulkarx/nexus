/**
 * Every upload and download the file browser starts goes through here (drag
 * and drop, context menu, keyboard): ask main which targets already exist
 * (transfer:checkConflicts), let the user choose Replace / Skip / Keep Both in
 * one sheet, then start files as single transfers and folders as folder
 * transfers. Entries main couldn't copy come back as `skipped` and are shown
 * in one toast with "Show details". The decision logic is transfer-plan.ts
 * (pure, tested); this is the IPC and the UI around it.
 */
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FileIcon, FolderIcon } from "lucide-react";
import { Button, Checkbox, Label, toast } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import { startDownload, startFolderTransfer, startUpload } from "@renderer/lib/use-transfers";
import { friendlyFsError } from "@shared/error-message";
import type { DirListing, TransferConflict, TransferFolderSkipped } from "@shared/ipc-contract";
import { formatBytes, formatModified } from "./file-format";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";
import {
  baseName,
  joinPath,
  pairConflicts,
  planTransfers,
  type ConflictChoice,
  type ConflictDecision,
  type TransferRequest,
  type TransferSource,
} from "./transfer-plan";

export type { TransferRequest, TransferSource } from "./transfer-plan";

interface PendingConflicts {
  request: TransferRequest;
  pairs: Array<{ item: TransferSource; existing: TransferConflict }>;
  resolve: (decision: ConflictDecision | null) => void;
}

interface SkippedReport {
  folder: string;
  skipped: TransferFolderSkipped[];
}

export interface TransferFlow {
  /** Checks for conflicts, asks if needed, then queues everything. Never throws. */
  start: (request: TransferRequest) => Promise<void>;
  /** The conflict sheet and skipped-items dialog; render it once next to the panes. */
  element: React.ReactNode;
}

export function useTransferFlow(): TransferFlow {
  const qc = useQueryClient();
  const [pending, setPending] = React.useState<PendingConflicts | null>(null);
  const [skipped, setSkipped] = React.useState<SkippedReport[] | null>(null);

  const start = React.useCallback(
    async (request: TransferRequest) => {
      if (request.items.length === 0) return;
      const { sessionId, direction, destDir, items } = request;

      let conflicts: TransferConflict[];
      try {
        ({ conflicts } = await ipc.transfer.checkConflicts({
          sessionId,
          direction,
          items: items.map((i) => ({ source: i.path, target: joinPath(destDir, i.name) })),
        }));
      } catch (err) {
        toast.error(`Couldn't start the ${direction === "upload" ? "upload" : "download"}`, {
          description: friendlyFsError(err).title,
        });
        return;
      }

      let decision: ConflictDecision = { choices: new Map() };
      if (conflicts.length > 0) {
        const answer = await new Promise<ConflictDecision | null>((resolve) =>
          setPending({ request, pairs: pairConflicts(request, conflicts), resolve }),
        );
        setPending(null);
        if (!answer) return;
        decision = answer;
      }

      // Names already in the destination (from its cached listing), so Keep Both picks a free one.
      const listing = qc.getQueryData<DirListing>(
        direction === "upload" ? ["remote", sessionId, destDir] : ["local", destDir],
      );
      const plan = planTransfers(request, conflicts, decision, listing?.entries.map((e) => e.name) ?? []);

      const found = new Map(conflicts.map(({ target, ...stamp }) => [target, stamp]));
      const failures: string[] = [];
      const skippedReports: SkippedReport[] = [];
      let startedFolder = false;
      for (const { source, target, targetName } of plan) {
        const local = direction === "upload" ? source.path : target;
        const remote = direction === "upload" ? target : source.path;
        try {
          if (source.isDir) {
            const result = await startFolderTransfer({
              sessionId,
              direction,
              localPath: local,
              remotePath: remote,
              replaceExisting: found.has(target),
            });
            startedFolder = true;
            if (result.skipped.length > 0) skippedReports.push({ folder: targetName, skipped: result.skipped });
          } else {
            const params = {
              sessionId,
              localPath: local,
              remotePath: remote,
              name: targetName,
              // What the sheet showed, so a change made since stops the transfer instead of being overwritten.
              expectedDestination: found.get(target) ?? null,
            };
            await (direction === "upload" ? startUpload(params) : startDownload(params));
          }
        } catch (err) {
          failures.push(`${source.name}: ${friendlyFsError(err).title}`);
        }
      }

      // Main creates the destination folders up front; per-file refreshes only touch the folders inside them.
      if (startedFolder) {
        void qc.invalidateQueries({
          queryKey: direction === "upload" ? ["remote", sessionId, destDir] : ["local", destDir],
        });
      }

      if (failures.length > 0) {
        toast.error(
          failures.length === plan.length
            ? `Couldn't start ${plan.length === 1 ? "the transfer" : `${plan.length} transfers`}`
            : `Started ${plan.length - failures.length} of ${plan.length} transfers`,
          {
            description:
              failures.slice(0, 5).join("\n") + (failures.length > 5 ? `\n…and ${failures.length - 5} more` : ""),
          },
        );
      }
      const skippedCount = skippedReports.reduce((n, r) => n + r.skipped.length, 0);
      if (skippedCount > 0) {
        toast.warning(`${skippedCount} item${skippedCount === 1 ? " was" : "s were"} skipped`, {
          description: "Some entries in the folder couldn't be copied.",
          duration: 15_000,
          action: { label: "Show details", onClick: () => setSkipped(skippedReports) },
        });
      }
    },
    [qc],
  );

  const element = (
    <>
      {pending && (
        <ConflictSheet
          key={pending.request.destDir + pending.pairs.length}
          pending={pending}
          onDone={(decision) => pending.resolve(decision)}
        />
      )}
      {skipped && <SkippedDialog reports={skipped} onClose={() => setSkipped(null)} />}
    </>
  );

  return { start, element };
}

// ── Conflict sheet ──────────────────────────────────────────────────────────

const CHOICES: Array<{ value: ConflictChoice; label: string }> = [
  { value: "replace", label: "Replace" },
  { value: "skip", label: "Skip" },
  { value: "keepBoth", label: "Keep Both" },
];

/** Three-way segmented choice (radio group semantics). Built here: lib/ui has no SegmentedControl yet. */
function ChoiceGroup({
  value,
  onChange,
  label,
}: {
  value: ConflictChoice;
  onChange: (value: ConflictChoice) => void;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex items-center rounded-medium bg-control-subtle p-0.5 shrink-0"
    >
      {CHOICES.map((c) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={value === c.value}
          onClick={() => onChange(c.value)}
          className={cn(
            "h-6 px-2.5 rounded-[6px] text-xs transition-colors focus-visible:outline-2 focus-visible:outline-accent",
            value === c.value ? "bg-[var(--bg)] text-primary shadow-sm" : "text-secondary hover:text-primary",
          )}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

function describeSide(size: number | undefined, mtime: number | undefined, isDir: boolean): string {
  if (isDir) return mtime ? `Folder · ${formatModified(mtime)}` : "Folder";
  const parts = [size === undefined ? "Size unknown" : formatBytes(size)];
  if (mtime) parts.push(formatModified(mtime));
  return parts.join(" · ");
}

function ConflictSheet({
  pending,
  onDone,
}: {
  pending: PendingConflicts;
  onDone: (decision: ConflictDecision | null) => void;
}) {
  const { pairs, request } = pending;
  const [choices, setChoices] = React.useState<Map<string, ConflictChoice>>(() => new Map());
  const [applyToAll, setApplyToAll] = React.useState(false);
  const [allChoice, setAllChoice] = React.useState<ConflictChoice>("replace");
  const finished = React.useRef(false);

  const finish = (decision: ConflictDecision | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(decision);
  };

  const targetOf = (item: TransferSource) => joinPath(request.destDir, item.name);
  const where = request.direction === "upload" ? "on the server" : "on this Mac";
  const title =
    pairs.length === 1
      ? `“${pairs[0].item.name}” already exists ${where}`
      : `${pairs.length} items already exist ${where}`;

  return (
    <PaneDialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
      title={title}
      description={`In ${baseName(request.destDir)} (${request.destDir}). Choose what to do with each; nothing is copied until you continue.`}
      size="large"
      onSubmit={() =>
        finish(applyToAll ? { choices: new Map(), fallback: allChoice } : { choices, fallback: "replace" })
      }
      footer={
        <>
          <PaneDialogClose asChild>
            <Button variant="filled">Stop</Button>
          </PaneDialogClose>
          <Button variant="accent" type="submit" autoFocus>
            Continue
          </Button>
        </>
      }
    >
      <div className="flex flex-col">
        {pairs.length > 1 && (
          <div className="flex items-center gap-3 px-4 py-2.5 border-b border-separator">
            <Label className="flex-1 cursor-pointer">
              <Checkbox checked={applyToAll} onCheckedChange={(c) => setApplyToAll(c === true)} />
              <span>Apply to all</span>
            </Label>
            {applyToAll && <ChoiceGroup value={allChoice} onChange={setAllChoice} label="For every item" />}
          </div>
        )}
        <ul className="flex flex-col max-h-80 overflow-y-auto">
          {pairs.map(({ item, existing }) => {
            const target = targetOf(item);
            const Icon = item.isDir ? FolderIcon : FileIcon;
            return (
              <li
                key={target}
                className={cn(
                  "flex items-center gap-3 px-4 py-2 border-b border-separator last:border-b-0",
                  applyToAll && "opacity-60",
                )}
              >
                <Icon
                  className={cn("size-4 shrink-0", item.isDir ? "text-support-yellow" : "text-secondary")}
                  aria-hidden="true"
                />
                <div className="flex-1 min-w-0 flex flex-col">
                  <span className="text-xs font-medium text-primary truncate" title={target}>
                    {item.name}
                  </span>
                  <span className="text-[11px] text-tertiary truncate">
                    Existing: {describeSide(existing.size, existing.mtime, existing.isDir)}
                  </span>
                  <span className="text-[11px] text-tertiary truncate">
                    New: {describeSide(item.size, item.mtime, item.isDir)}
                    {item.isDir && existing.isDir && " — Replace merges, overwriting files with the same name"}
                  </span>
                </div>
                {!applyToAll && (
                  <ChoiceGroup
                    label={`For ${item.name}`}
                    value={choices.get(target) ?? "replace"}
                    onChange={(v) => setChoices((prev) => new Map(prev).set(target, v))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </PaneDialog>
  );
}

// ── Skipped entries ─────────────────────────────────────────────────────────

function SkippedDialog({ reports, onClose }: { reports: SkippedReport[]; onClose: () => void }) {
  return (
    <PaneDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Skipped items"
      description="These entries weren't copied. Everything else in the folder was queued."
      size="large"
      footer={
        <PaneDialogClose asChild>
          <Button variant="accent" autoFocus>
            Done
          </Button>
        </PaneDialogClose>
      }
    >
      <div className="flex flex-col px-4 py-3 gap-3 select-text">
        {reports.map((r) => (
          <section key={r.folder}>
            <h3 className="text-xs font-semibold text-secondary mb-1">{r.folder}</h3>
            <ul className="flex flex-col gap-1">
              {r.skipped.map((s) => (
                <li key={s.path} className="text-xs">
                  <span className="font-mono text-primary break-all">{s.path}</span>
                  <span className="text-tertiary"> — {s.reason}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </PaneDialog>
  );
}
