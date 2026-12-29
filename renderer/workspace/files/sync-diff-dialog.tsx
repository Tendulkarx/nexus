import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertDialog, Button, Dialog, Text, toast } from "@renderer/lib/ui";
import { Loader2Icon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import type { SyncPlanEntry } from "@shared/ipc-contract";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
} from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { MergeView } from "@codemirror/merge";
import { languageExtension, nexusHighlightStyle, editorTheme } from "../editor/editor-theme";
import { joinPath } from "./transfer-plan";

interface SyncDiffDialogProps {
  sessionId: string;
  localRoot: string;
  remoteRoot: string;
  entry: SyncPlanEntry;
  onClose: () => void;
}

/**
 * Line-level diff for one sync plan entry, fetched on demand (see sync:diff)
 * rather than eagerly for the whole plan. Built on @codemirror/merge's
 * MergeView so it gets a real side-by-side merge UI — with the same
 * syntax highlighting and theming as the quick editor — for free.
 */
export function SyncDiffDialog({ sessionId, localRoot, remoteRoot, entry, onClose }: SyncDiffDialogProps) {
  const query = useQuery({
    queryKey: ["sync-diff", sessionId, localRoot, remoteRoot, entry.relPath],
    queryFn: () => ipc.sync.diff({ sessionId, localRoot, remoteRoot, relPath: entry.relPath }),
    retry: 0,
    staleTime: 0,
  });

  const mergeContainerRef = React.useRef<HTMLDivElement>(null);
  const mergeViewRef = React.useRef<MergeView | null>(null);
  const [mergedText, setMergedText] = React.useState("");
  const [localConflict, setLocalConflict] = React.useState(false);
  const [localConflictVersion, setLocalConflictVersion] = React.useState<string | null>(null);
  const [remoteConflict, setRemoteConflict] = React.useState<"changed" | "missing" | "unverified" | null>(null);
  const [remoteConflictVersion, setRemoteConflictVersion] = React.useState<string | null>(null);

  const canDiff =
    !!query.data &&
    !query.data.local.isBinary &&
    !query.data.remote.isBinary &&
    !query.data.local.truncated &&
    !query.data.remote.truncated;

  React.useEffect(() => {
    if (!canDiff || !mergeContainerRef.current || mergeViewRef.current || !query.data) return;

    const shared = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      drawSelection(),
      EditorView.lineWrapping,
      EditorState.readOnly.of(true),
      languageExtension(entry.relPath) ?? [],
      syntaxHighlighting(nexusHighlightStyle),
      editorTheme,
    ];
    const view = new MergeView({
      a: { doc: query.data.local.text, extensions: shared },
      b: { doc: query.data.remote.text, extensions: shared },
      parent: mergeContainerRef.current,
      gutter: true,
      highlightChanges: true,
      collapseUnchanged: {},
    });
    view.dom.style.height = "100%";
    view.dom.style.overflow = "auto";
    mergeViewRef.current = view;

    return () => {
      view.destroy();
      mergeViewRef.current = null;
    };
  }, [canDiff, query.data, entry.relPath]);

  React.useEffect(() => {
    if (query.data?.local.text !== undefined) setMergedText(query.data.local.text);
  }, [query.data]);

  async function applyLocal(confirmedVersion?: string) {
    if (!query.data?.local.version) throw new Error("The preview has no complete version; preview it again.");
    const result = await ipc.local.writeFile({
      path: joinPath(localRoot, entry.relPath),
      content: mergedText,
      expectedVersion: confirmedVersion ?? query.data.local.version,
    });
    if (result.status === "saved") {
      toast.success("Applied merged text to the local file");
      onClose();
      return;
    }
    if (result.reason === "changed" || result.reason === "missing") {
      setLocalConflictVersion(result.currentVersion);
      setLocalConflict(true);
      return;
    }
    toast.error("Couldn't verify the local file", {
      description: "The file wasn't changed.",
    });
  }

  async function applyRemote(confirmedVersion?: string, overwriteUnverified = false) {
    const remotePath = joinPath(remoteRoot, entry.relPath);
    if (!query.data?.remote.version) throw new Error("The preview has no complete version; preview it again.");
    const result = await ipc.edit.quickSave({
      sessionId,
      path: remotePath,
      content: mergedText,
      expectedVersion: confirmedVersion ?? query.data.remote.version,
      overwriteUnverified,
    });
    if (result.status === "saved") {
      toast.success("Applied merged text to the remote file");
      onClose();
      return;
    }
    setRemoteConflictVersion(result.conflict.currentVersion);
    setRemoteConflict(result.conflict.reason);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Diff — ${entry.relPath}`}
      size="xlarge"
    >
      <div className="h-[65vh] min-h-0 flex flex-col">
        {canDiff && (
          <div className="grid grid-cols-2 gap-3 px-3 py-1.5 border-b border-separator shrink-0">
            <Text variant="small-strong" color="secondary">
              Local ({localRoot})
            </Text>
            <Text variant="small-strong" color="secondary">
              Remote ({remoteRoot})
            </Text>
          </div>
        )}

        {query.isPending ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2Icon className="size-5 animate-spin text-tertiary" />
          </div>
        ) : query.isError ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <Text color="secondary" variant="small">
              {query.error.message}
            </Text>
          </div>
        ) : !canDiff ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-center p-6">
            <Text color="secondary">
              {query.data.local.isBinary || query.data.remote.isBinary
                ? "This looks like a binary file and can't be diffed inline."
                : "This file is too large for the inline diff (over 256 KB)."}
            </Text>
          </div>
        ) : (
          <>
            <div className="flex-1 min-h-0 flex m-3 mt-2 rounded-medium border border-separator overflow-hidden bg-control-subtle/40">
              <div ref={mergeContainerRef} className="flex-1 min-w-0 overflow-hidden" />
            </div>
            <div className="shrink-0 px-3 pb-3">
              <Text variant="small-strong" color="secondary" className="block mb-1">
                Merged text
              </Text>
              <textarea
                className="h-28 w-full resize-y rounded-medium border border-separator bg-control-subtle p-2 font-mono text-xs text-primary"
                value={mergedText}
                onChange={(event) => setMergedText(event.target.value)}
                aria-label="Merged text"
              />
              <div className="mt-2 flex justify-end gap-2">
                <Button
                  variant="filled"
                  onClick={() =>
                    void applyLocal().catch((err) =>
                      toast.error("Couldn't apply locally", {
                        description: err instanceof Error ? err.message : String(err),
                      }),
                    )
                  }
                >
                  Apply to local
                </Button>
                <Button
                  variant="accent"
                  onClick={() =>
                    void applyRemote().catch((err) =>
                      toast.error("Couldn't apply remotely", {
                        description: err instanceof Error ? err.message : String(err),
                      }),
                    )
                  }
                >
                  Apply to remote
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
      <AlertDialog
        open={localConflict}
        onOpenChange={setLocalConflict}
        title="Replace the local file?"
        description="The local file changed after the preview. Confirming replaces it only after a fresh version check."
        confirmLabel="Replace local"
        confirmVariant="destructive"
        danger
        onConfirm={() => {
          if (localConflictVersion) void applyLocal(localConflictVersion).catch((err) => toast.error(String(err)));
        }}
      />
      <AlertDialog
        open={remoteConflict !== null}
        onOpenChange={(open) => !open && setRemoteConflict(null)}
        title="Replace the remote file?"
        description={
          remoteConflict === "unverified"
            ? "The remote file couldn't be verified. Confirm explicitly to replace it."
            : "The remote file changed after the preview. Confirming replaces the file only after a fresh version check."
        }
        confirmLabel="Replace remote"
        confirmVariant="destructive"
        danger
        onConfirm={() => {
          setRemoteConflict(null);
          void applyRemote(
            remoteConflict === "unverified" ? undefined : (remoteConflictVersion ?? undefined),
            remoteConflict === "unverified",
          );
        }}
      />
    </Dialog>
  );
}
