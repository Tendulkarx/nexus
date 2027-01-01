/**
 * Side-by-side diff of two texts. Both sides are editable — paste into
 * either, or open a local file — and differences update as you type. Built on
 * the same @codemirror/merge MergeView and editor theme as the sync diff.
 */
import * as React from "react";
import {
  EditorView,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
} from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { MergeView } from "@codemirror/merge";
import { ArrowLeftRightIcon, ChevronDownIcon, ChevronUpIcon, FileIcon } from "lucide-react";
import { AlertDialog, Button, SegmentedControl, Text, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { languageExtension, nexusHighlightStyle, editorTheme } from "@renderer/workspace/editor/editor-theme";
import {
  diffLines,
  mergeThreeWay,
  resolveMergeConflicts,
  type ConflictResolution,
  type ThreeWayMergeResult,
} from "@shared/visual-merge";
import { ToolLayout } from "./tool-layout";
import { DIFF_FILES_EVENT, takePendingDiffFiles, type DiffFile } from "./tool-tabs";

interface Side {
  /** Server files are shown as copies: they have no version, so they can't be saved. */
  remote?: boolean;
  name: string | null;
  doc: string;
  version: string | null;
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

async function loadSide({ path, sessionId }: DiffFile): Promise<Side> {
  const file = sessionId ? await ipc.remote.readFile({ sessionId, path }) : await ipc.local.readFile({ path });
  if (file.isBinary) throw new Error(`${basename(path)} looks like a binary file`);
  if (file.truncated) throw new Error(`${basename(path)} is too large to compare here (256 KB limit)`);
  if (sessionId) return { name: path, doc: file.text, version: null, remote: true };
  return { name: path, doc: file.text, version: file.version ?? null };
}

export function DiffTool() {
  // Docs live in refs so typing doesn't re-render; `sides` only changes when a
  // file is opened or the sides swap, which rebuilds the view with the right language.
  const docs = React.useRef<[string, string]>(["", ""]);
  const [sides, setSides] = React.useState<[Side, Side]>([
    { name: null, doc: "", version: null },
    { name: null, doc: "", version: null },
  ]);
  const [base, setBase] = React.useState<Side>({ name: null, doc: "", version: null });
  const [merge, setMerge] = React.useState<ThreeWayMergeResult | null>(null);
  const [mergeChoices, setMergeChoices] = React.useState<(ConflictResolution | null)[]>([]);
  const [mergedText, setMergedText] = React.useState("");
  const containerRef = React.useRef<HTMLDivElement>(null);
  const mergeViewRef = React.useRef<MergeView | null>(null);
  const [changeIndex, setChangeIndex] = React.useState(-1);
  const [localWriteConflict, setLocalWriteConflict] = React.useState(false);
  const [pendingSave, setPendingSave] = React.useState<0 | 1 | null>(null);
  const [conflictVersion, setConflictVersion] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!containerRef.current) return;
    const extensions = (index: 0 | 1) => [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      drawSelection(),
      EditorView.lineWrapping,
      sides[index].name ? (languageExtension(sides[index].name!) ?? []) : [],
      syntaxHighlighting(nexusHighlightStyle),
      editorTheme,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          docs.current[index] = u.state.doc.toString();
          setMerge(null);
          setMergedText("");
          setMergeChoices([]);
        }
      }),
      EditorView.contentAttributes.of({ "aria-label": index === 0 ? "Left text" : "Right text" }),
    ];
    const view = new MergeView({
      a: { doc: sides[0].doc, extensions: extensions(0) },
      b: { doc: sides[1].doc, extensions: extensions(1) },
      parent: containerRef.current,
      gutter: true,
      highlightChanges: true,
    });
    mergeViewRef.current = view;
    view.dom.style.height = "100%";
    docs.current = [sides[0].doc, sides[1].doc];
    setMerge(null);
    setMergedText("");
    setMergeChoices([]);
    setChangeIndex(-1);
    return () => {
      mergeViewRef.current = null;
      view.destroy();
    };
  }, [sides]);

  React.useEffect(() => {
    async function loadPending() {
      const files = takePendingDiffFiles();
      if (!files) return;
      try {
        setSides(await Promise.all([loadSide(files[0]), loadSide(files[1])]));
        setLocalWriteConflict(false);
        setPendingSave(null);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Couldn't read the files");
      }
    }
    void loadPending();
    const onFiles = () => void loadPending();
    window.addEventListener(DIFF_FILES_EVENT, onFiles);
    return () => window.removeEventListener(DIFF_FILES_EVENT, onFiles);
  }, []);

  async function openFile(index: 0 | 1) {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Open file to compare",
      properties: ["openFile"],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return;
    try {
      const file = await ipc.local.readFile({ path });
      if (file.isBinary) {
        toast.error(`${basename(path)} looks like a binary file`);
        return;
      }
      if (file.truncated) {
        toast.error(`${basename(path)} is too large to edit safely here`);
        return;
      }
      const next: [Side, Side] = [
        { ...sides[0], doc: docs.current[0] },
        { ...sides[1], doc: docs.current[1] },
      ];
      next[index] = { name: path, doc: file.text, version: file.version ?? null };
      setSides(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't read the file");
    }
  }

  async function openBase() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: "Open the common base",
      properties: ["openFile"],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return;
    try {
      const file = await ipc.local.readFile({ path });
      if (file.isBinary) {
        toast.error(`${basename(path)} looks like a binary file`);
        return;
      }
      if (file.truncated) {
        toast.error(`${basename(path)} is too large to merge safely here`);
        return;
      }
      setBase({ name: path, doc: file.text, version: file.version ?? null });
      setMerge(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't read the base");
    }
  }

  function runMerge() {
    if (!base.name) {
      toast.error("Open a common base first");
      return;
    }
    const result = mergeThreeWay(base.doc, docs.current[0], docs.current[1]);
    setMerge(result);
    setMergeChoices(result.conflicts.map(() => null));
    setMergedText(
      resolveMergeConflicts(
        result,
        result.conflicts.map(() => "base"),
      ),
    );
  }

  function chooseConflict(index: number, choice: ConflictResolution) {
    if (!merge) return;
    const choices = mergeChoices.slice();
    choices[index] = choice;
    setMergeChoices(choices);
    setMergedText(
      resolveMergeConflicts(
        merge,
        choices.map((choice) => choice ?? "base"),
      ),
    );
  }

  function applyMerged(index: 0 | 1) {
    const next = [...sides] as [Side, Side];
    next[index] = { ...sides[index], doc: mergedText };
    docs.current[index] = mergedText;
    setSides(next);
  }

  function navigateChange(direction: -1 | 1) {
    const hunks = diffLines(docs.current[0], docs.current[1]);
    if (hunks.length === 0) return;
    const next =
      changeIndex < 0
        ? direction > 0
          ? 0
          : hunks.length - 1
        : Math.max(0, Math.min(hunks.length - 1, changeIndex + direction));
    setChangeIndex(next);
    const view = mergeViewRef.current?.a;
    if (!view) return;
    const lineNumber = Math.min(view.state.doc.lines, hunks[next]!.baseStart + 1);
    const line = view.state.doc.line(lineNumber);
    view.dispatch({
      selection: { anchor: line.from },
      scrollIntoView: true,
    });
  }

  async function saveLocal(index: 0 | 1, confirmedVersion?: string) {
    const side = sides[index];
    if (!side.name || !side.version) {
      toast.error("Open a local file on this side before saving");
      return;
    }
    try {
      const result = await ipc.local.writeFile({
        path: side.name,
        content: docs.current[index],
        expectedVersion: confirmedVersion ?? side.version,
      });
      if (result.status === "saved") {
        setSides((current) => {
          const next = [...current] as [Side, Side];
          next[index] = { ...next[index], version: result.version };
          return next;
        });
        toast.success(`Saved ${basename(side.name)}`);
        setLocalWriteConflict(false);
        setPendingSave(null);
        return;
      }
      if (!result.currentVersion) {
        toast.error("Couldn't verify the local file; nothing was saved.");
        return;
      }
      setConflictVersion(result.currentVersion);
      setPendingSave(index);
      setLocalWriteConflict(true);
    } catch (err) {
      toast.error("Couldn't save the local file", { description: err instanceof Error ? err.message : String(err) });
    }
  }

  function swap() {
    setSides([
      { ...sides[1], doc: docs.current[1] },
      { ...sides[0], doc: docs.current[0] },
    ]);
  }

  function sideLabel(index: 0 | 1) {
    const { name, remote } = sides[index];
    if (!name) return index === 0 ? "Left: paste or open a file" : "Right: paste or open a file";
    return remote ? `${basename(name)} (server copy)` : basename(name);
  }

  return (
    <>
      <ToolLayout
        title="Diff"
        description="Paste text into each side or open local files. Both sides stay editable."
        form={
          <div className="flex w-full items-center gap-2">
            <Button variant="filled" onClick={() => void openBase()} className="gap-1.5">
              <FileIcon className="size-3.5" aria-hidden="true" />
              Common base…
            </Button>
            {base.name && (
              <span className="max-w-32 truncate text-xs text-secondary" title={base.name}>
                {basename(base.name)}
              </span>
            )}
            <Button variant="filled" onClick={() => void openFile(0)} className="gap-1.5">
              <FileIcon className="size-3.5" aria-hidden="true" />
              Open left…
            </Button>
            <span className="flex-1 truncate text-xs text-secondary" title={sides[0].name ?? undefined}>
              {sideLabel(0)}
            </span>
            <Button variant="transparent" iconOnly onClick={swap} aria-label="Swap sides">
              <ArrowLeftRightIcon className="size-3.5" />
            </Button>
            <span className="flex-1 truncate text-right text-xs text-secondary" title={sides[1].name ?? undefined}>
              {sideLabel(1)}
            </span>
            <Button variant="filled" onClick={() => void openFile(1)} className="gap-1.5">
              <FileIcon className="size-3.5" aria-hidden="true" />
              Open right…
            </Button>
            <Button variant="accent" onClick={runMerge}>
              Merge
            </Button>
            <Button variant="filled" size="small" disabled={!sides[0].version} onClick={() => void saveLocal(0)}>
              Save left
            </Button>
            <Button variant="filled" size="small" disabled={!sides[1].version} onClick={() => void saveLocal(1)}>
              Save right
            </Button>
            <Button variant="transparent" iconOnly onClick={() => navigateChange(-1)} aria-label="Previous change">
              <ChevronUpIcon className="size-3.5" />
            </Button>
            <Button variant="transparent" iconOnly onClick={() => navigateChange(1)} aria-label="Next change">
              <ChevronDownIcon className="size-3.5" />
            </Button>
          </div>
        }
      >
        <div className="h-full flex">
          <div ref={containerRef} className="flex-1 min-w-0" />
          {merge && (
            <div className="w-[280px] shrink-0 border-l border-separator flex flex-col">
              <div className="px-3 py-2 border-b border-separator">
                <Text variant="small-strong">
                  {merge.conflicts.length === 0
                    ? "Merge ready"
                    : `${merge.conflicts.length} conflict${merge.conflicts.length === 1 ? "" : "s"}`}
                </Text>
                <div className="mt-2 flex gap-1">
                  <Button
                    variant="filled"
                    size="small"
                    disabled={mergeChoices.some((choice) => choice === null)}
                    onClick={() => applyMerged(0)}
                  >
                    Use left
                  </Button>
                  <Button
                    variant="accent"
                    size="small"
                    disabled={mergeChoices.some((choice) => choice === null)}
                    onClick={() => applyMerged(1)}
                  >
                    Use right
                  </Button>
                </div>
              </div>
              <div className="flex-1 overflow-auto">
                {merge.conflicts.length === 0 ? (
                  <pre className="p-3 text-xs font-mono whitespace-pre-wrap break-words">{mergedText}</pre>
                ) : (
                  merge.conflicts.map((_, index) => (
                    <div key={index} className="p-3 border-b border-separator">
                      <Text variant="small" color="tertiary">
                        Conflict {index + 1}
                      </Text>
                      <SegmentedControl
                        className="mt-2"
                        size="small"
                        aria-label={`Resolve conflict ${index + 1}`}
                        value={mergeChoices[index] ?? ""}
                        onValueChange={(choice) => chooseConflict(index, choice as ConflictResolution)}
                        options={[
                          { value: "base", label: "Base" },
                          { value: "left", label: "Left" },
                          { value: "right", label: "Right" },
                        ]}
                      />
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </ToolLayout>
      <AlertDialog
        open={localWriteConflict}
        onOpenChange={setLocalWriteConflict}
        title="Replace the local file?"
        description="The file changed after the preview or couldn't be verified. Confirming replaces it only after a fresh version check."
        confirmLabel="Replace"
        confirmVariant="destructive"
        danger
        onConfirm={() => {
          setLocalWriteConflict(false);
          if (pendingSave !== null && conflictVersion) void saveLocal(pendingSave, conflictVersion);
        }}
      />
    </>
  );
}
