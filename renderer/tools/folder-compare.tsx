import * as React from "react";
import { FolderOpenIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { AlertDialog, Button, Input, Text, toast, Dialog } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import type {
  FolderCompareResult,
  FolderCompareSide,
  FolderCompareStatus,
  TransferFileStamp,
} from "@shared/ipc-contract";
import { ToolLayout, Field, ResultsTable, EmptyResults } from "./tool-layout";
import { cleanIpcError } from "./use-scan";
import { GitCompareIcon } from "lucide-react";
import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
} from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { editorTheme, languageExtension, nexusHighlightStyle } from "@renderer/workspace/editor/editor-theme";

const STATUS_LABEL: Record<FolderCompareStatus, string> = {
  different: "Different",
  "left-only": "Only left",
  "right-only": "Only right",
  same: "Same",
};

const STATUS_CLASS: Record<FolderCompareStatus, string> = {
  different: "bg-support-yellow/15 text-primary",
  "left-only": "bg-support-blue/15 text-primary",
  "right-only": "bg-support-red/15 text-primary",
  same: "bg-control-subtle text-secondary",
};

const FILTERS: FolderCompareStatus[] = ["different", "left-only", "right-only", "same"];

function formatSide(side?: FolderCompareSide): string {
  if (!side) return "—";
  const size =
    side.size < 1024
      ? `${side.size} B`
      : side.size < 1024 ** 2
        ? `${(side.size / 1024).toFixed(1)} KB`
        : `${(side.size / 1024 ** 2).toFixed(1)} MB`;
  const date = new Date(side.mtime).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return `${size} · ${date}`;
}

async function chooseFolder(): Promise<string | null> {
  const result = await window.nexusAPI.dialog.showOpenDialog({
    title: "Choose a folder",
    properties: ["openDirectory"],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

function FolderCompareEntryDialog({
  left,
  right,
  relPath,
  onClose,
  onCopied,
}: {
  left: string;
  right: string;
  relPath: string;
  onClose: () => void;
  onCopied: () => void;
}) {
  const [data, setData] = React.useState<Awaited<ReturnType<typeof ipc.tools.diffFolderFile>> | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = React.useState(false);
  const [pendingDirection, setPendingDirection] = React.useState<"left-to-right" | "right-to-left" | null>(null);
  const [confirmedDestination, setConfirmedDestination] = React.useState<{
    stamp: TransferFileStamp | null;
    version: string;
  } | null>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    void ipc.tools
      .diffFolderFile({ leftRoot: left, rightRoot: right, relPath })
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [left, right, relPath]);

  const canDiff =
    !!data && !data.left.isBinary && !data.right.isBinary && !data.left.truncated && !data.right.truncated;

  React.useEffect(() => {
    if (!canDiff || !containerRef.current || !data) return;
    const shared = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      drawSelection(),
      EditorView.lineWrapping,
      EditorState.readOnly.of(true),
      languageExtension(relPath) ?? [],
      syntaxHighlighting(nexusHighlightStyle),
      editorTheme,
    ];
    const view = new MergeView({
      a: { doc: data.left.text, extensions: shared },
      b: { doc: data.right.text, extensions: shared },
      parent: containerRef.current,
      gutter: true,
      highlightChanges: true,
      collapseUnchanged: {},
    });
    view.dom.style.height = "100%";
    return () => view.destroy();
  }, [canDiff, data, relPath]);

  async function copy(direction: "left-to-right" | "right-to-left", confirmed?: typeof confirmedDestination) {
    if (!data) return;
    const source = direction === "left-to-right" ? data.left : data.right;
    const destination = direction === "left-to-right" ? data.right : data.left;
    try {
      const result = await ipc.tools.applyFolderCompare({
        leftRoot: left,
        rightRoot: right,
        relPath,
        direction,
        expectedSource: source.stamp ?? null,
        expectedDestination: confirmed ? confirmed.stamp : (destination.stamp ?? null),
        expectedSourceVersion: source.version ?? "",
        expectedDestinationVersion: confirmed?.version ?? destination.version ?? "",
      });
      if (result.status === "copied") {
        toast.success(direction === "left-to-right" ? "Copied left to right" : "Copied right to left");
        onCopied();
        onClose();
        return;
      }
      if (result.reason === "source-changed" || result.reason === "source-missing" || result.reason === "unverified") {
        toast.error("Nothing was copied", {
          description:
            result.reason === "source-changed"
              ? "The source changed after the preview."
              : result.reason === "source-missing"
                ? "The source no longer exists."
                : "The source or destination couldn't be checked.",
        });
        return;
      }
      if (!result.currentDestinationVersion) {
        toast.error("The destination changed; reopen the preview before copying.");
        return;
      }
      setConfirmedDestination({ stamp: result.currentDestination, version: result.currentDestinationVersion });
      setPendingDirection(direction);
      setConfirmOverwrite(true);
    } catch (err) {
      toast.error("Couldn't copy the file", { description: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()} title={`Preview — ${relPath}`} size="xlarge">
        <div className="h-[65vh] flex flex-col">
          {error ? (
            <Text color="secondary" className="m-auto">
              {error}
            </Text>
          ) : !data ? (
            <Text color="tertiary" className="m-auto">
              Reading both files…
            </Text>
          ) : !canDiff ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6">
              <Text color="secondary">
                {data.left.isBinary || data.right.isBinary
                  ? "This looks like a binary file and can't be diffed inline."
                  : "One side is too large for the inline diff (over 256 KB)."}
              </Text>
              <Text variant="small" color="tertiary">
                Binary and large files can still be copied explicitly.
              </Text>
            </div>
          ) : (
            <div ref={containerRef} className="flex-1 m-3 rounded-medium border border-separator overflow-hidden" />
          )}
          {data && (
            <div className="shrink-0 flex justify-end gap-2 border-t border-separator px-4 py-3">
              <Button variant="filled" disabled={!data.right.stamp} onClick={() => void copy("right-to-left")}>
                Copy right → left
              </Button>
              <Button variant="accent" disabled={!data.left.stamp} onClick={() => void copy("left-to-right")}>
                Copy left → right
              </Button>
            </div>
          )}
        </div>
      </Dialog>
      <AlertDialog
        open={confirmOverwrite}
        onOpenChange={setConfirmOverwrite}
        title="Replace the destination?"
        description="The destination changed or did not exist when the preview was made. Confirming replaces it only after a fresh check."
        confirmLabel="Replace"
        confirmVariant="destructive"
        danger
        onConfirm={() => {
          setConfirmOverwrite(false);
          if (pendingDirection && confirmedDestination) void copy(pendingDirection, confirmedDestination);
        }}
      />
    </>
  );
}

export function FolderCompareTool() {
  const [left, setLeft] = React.useState("");
  const [right, setRight] = React.useState("");
  const [result, setResult] = React.useState<FolderCompareResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [running, setRunning] = React.useState(false);
  const [diffEntry, setDiffEntry] = React.useState<string | null>(null);
  // "Same" is hidden by default: the interesting rows are the differences.
  const [shown, setShown] = React.useState<Set<FolderCompareStatus>>(new Set(["different", "left-only", "right-only"]));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setRunning(true);
    setError(null);
    try {
      setResult(await ipc.tools.compareFolders({ left, right }));
    } catch (err) {
      setResult(null);
      setError(cleanIpcError(err instanceof Error ? err.message : String(err)));
    } finally {
      setRunning(false);
    }
  }

  function toggle(status: FolderCompareStatus) {
    const next = new Set(shown);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    setShown(next);
  }

  const counts = Object.fromEntries(FILTERS.map((f) => [f, 0])) as Record<FolderCompareStatus, number>;
  for (const entry of result?.entries ?? []) counts[entry.status]++;
  const rows = result?.entries.filter((e) => shown.has(e.status)) ?? [];

  const folderField = (label: string, value: string, set: (v: string) => void) => (
    <Field label={label} className="flex-1 min-w-56">
      <div className="flex gap-1">
        <Input value={value} onChange={(e) => set(e.target.value)} placeholder="/Users/you/folder" required />
        <Button
          type="button"
          variant="filled"
          iconOnly
          aria-label={`Choose ${label.toLowerCase()}`}
          onClick={() => void chooseFolder().then((p) => p && set(p))}
        >
          <FolderOpenIcon className="size-3.5" />
        </Button>
      </div>
    </Field>
  );

  return (
    <ToolLayout
      title="Folder compare"
      description="Compares two local folders by file name, size and modified time. File contents aren't read."
      status={
        error ? (
          <span className="text-support-red">{error}</span>
        ) : result ? (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Show">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={shown.has(f)}
                onClick={() => toggle(f)}
                className={cn(
                  "rounded-pill border px-2.5 py-0.5 text-xs transition-colors",
                  shown.has(f) ? "border-accent text-primary bg-accent/10" : "border-separator text-secondary",
                )}
              >
                {STATUS_LABEL[f]} {counts[f]}
              </button>
            ))}
            {result.truncated && <span>Partial: stopped at 20,000 files per side.</span>}
          </div>
        ) : null
      }
      form={
        <form onSubmit={(e) => void submit(e)} className="flex flex-wrap items-end gap-2 w-full">
          {folderField("Left folder", left, setLeft)}
          {folderField("Right folder", right, setRight)}
          <Button type="submit" variant="accent" disabled={running} className="w-24">
            {running ? "Comparing…" : "Compare"}
          </Button>
        </form>
      }
    >
      {!result ? (
        <EmptyResults>{running ? "Reading both folders…" : "Choose two folders to compare."}</EmptyResults>
      ) : rows.length === 0 ? (
        <EmptyResults>
          {result.entries.length === 0 ? "Both folders are empty." : "Nothing matches the selected filters."}
        </EmptyResults>
      ) : (
        <ResultsTable columns={["Status", "File", "Left", "Right", ""]}>
          {rows.map((entry) => (
            <tr key={entry.relPath} className="border-b border-separator/50">
              <td className="px-5 py-1.5">
                <span className={cn("rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap", STATUS_CLASS[entry.status])}>
                  {STATUS_LABEL[entry.status]}
                </span>
              </td>
              <td className="px-5 py-1.5 font-mono text-xs break-all">{entry.relPath}</td>
              <td className="px-5 py-1.5 text-xs text-secondary whitespace-nowrap">{formatSide(entry.left)}</td>
              <td className="px-5 py-1.5 text-xs text-secondary whitespace-nowrap">{formatSide(entry.right)}</td>
              <td className="px-3 py-1.5 text-right">
                {entry.status !== "same" && (
                  <Button
                    variant="transparent"
                    size="small"
                    iconOnly
                    aria-label={`Preview ${entry.relPath}`}
                    onClick={() => setDiffEntry(entry.relPath)}
                  >
                    <GitCompareIcon className="size-3.5" />
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </ResultsTable>
      )}
      {diffEntry && (
        <FolderCompareEntryDialog
          left={left}
          right={right}
          relPath={diffEntry}
          onClose={() => setDiffEntry(null)}
          onCopied={() => {
            void ipc.tools
              .compareFolders({ left, right })
              .then(setResult)
              .catch((err) => setError(cleanIpcError(String(err))));
          }}
        />
      )}
    </ToolLayout>
  );
}
