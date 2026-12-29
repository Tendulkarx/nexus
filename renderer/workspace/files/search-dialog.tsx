import * as React from "react";
import { Button, Input, Text, ScrollArea } from "@renderer/lib/ui";
import { SearchIcon, Loader2Icon, AlertCircleIcon, FolderIcon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { friendlyFsError } from "@shared/error-message";
import type { NameSearchMatch, SearchMatch } from "@shared/ipc-contract";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";

interface SearchDialogProps {
  sessionId: string;
  rootPath: string;
  onClose: () => void;
  /** Opens the file in the editor at the matching line. */
  onOpenMatch: (match: SearchMatch) => void;
  /** Shows the file's folder in the pane instead. */
  onNavigate: (path: string) => void;
  supportsContent: boolean;
}

function parentDir(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx <= 0 ? "/" : filePath.slice(0, idx);
}

type SearchState =
  | { status: "idle" }
  | { status: "running"; run: number }
  | {
      status: "done";
      kind: "names" | "contents";
      matches: SearchMatch[];
      nameMatches: NameSearchMatch[];
      truncated: boolean;
    }
  | { status: "error"; message: string }
  | { status: "canceled" };

/**
 * Recursive name or content search within the current remote directory.
 * Names work across file sessions; contents work over SSH/SFTP.
 */
export function SearchDialog({
  sessionId,
  rootPath,
  onClose,
  onOpenMatch,
  onNavigate,
  supportsContent,
}: SearchDialogProps) {
  const [query, setQuery] = React.useState("");
  const [kind, setKind] = React.useState<"names" | "contents">(supportsContent ? "contents" : "names");
  const [state, setState] = React.useState<SearchState>({ status: "idle" });
  const runRef = React.useRef(0);
  const activeSearchId = React.useRef<string | null>(null);
  const running = state.status === "running";

  // Closing the dialog counts as cancelling: a late result has nowhere to go.
  React.useEffect(
    () => () => {
      if (activeSearchId.current) {
        void ipc.remote.cancelSearch({ sessionId, searchId: activeSearchId.current });
      }
      runRef.current++;
    },
    [sessionId],
  );

  function runSearch() {
    const trimmed = query.trim();
    if (!trimmed || running) return;
    const run = ++runRef.current;
    const searchId = `${Date.now()}-${run}`;
    activeSearchId.current = searchId;
    setState({ status: "running", run });
    ipc.remote
      .search({ sessionId, path: rootPath, query: trimmed, kind, searchId })
      .then((data) => {
        if (runRef.current === run)
          setState({
            status: "done",
            kind,
            matches: data.matches,
            nameMatches: data.nameMatches ?? [],
            truncated: data.truncated,
          });
      })
      .catch((err) => {
        if (runRef.current === run) setState({ status: "error", message: friendlyFsError(err).title });
      });
  }

  function cancelSearch() {
    if (activeSearchId.current) {
      void ipc.remote.cancelSearch({ sessionId, searchId: activeSearchId.current });
    }
    activeSearchId.current = null;
    runRef.current++;
    setState({ status: "canceled" });
  }

  let results: React.ReactNode;
  switch (state.status) {
    case "running":
      results = (
        <div className="flex flex-col items-center justify-center gap-2 h-full">
          <Loader2Icon className="size-5 animate-spin text-tertiary" aria-hidden="true" />
          <Text variant="small" color="tertiary">
            Searching…
          </Text>
        </div>
      );
      break;
    case "idle":
      results = (
        <div className="flex items-center justify-center h-full p-6 text-center">
          <Text variant="small" color="tertiary">
            {kind === "contents"
              ? "Searches file contents recursively within this folder."
              : "Searches file and folder names recursively within this folder."}
          </Text>
        </div>
      );
      break;
    case "canceled":
      results = (
        <div className="flex items-center justify-center h-full p-6 text-center">
          <Text variant="small" color="tertiary">
            Search cancelled.
          </Text>
        </div>
      );
      break;
    case "error":
      results = (
        <div role="alert" className="flex flex-col items-center justify-center gap-2 h-full p-6 text-center">
          <AlertCircleIcon className="size-5 text-tertiary" aria-hidden="true" />
          <Text variant="small" color="secondary" className="select-text">
            {state.message}
          </Text>
          <Button variant="filled" size="small" onClick={runSearch}>
            Try Again
          </Button>
        </div>
      );
      break;
    case "done":
      if (state.kind === "names") {
        results =
          state.nameMatches.length === 0 ? (
            <div className="flex items-center justify-center h-full">
              <Text variant="small" color="tertiary">
                No matches found.
              </Text>
            </div>
          ) : (
            <ScrollArea className="h-full">
              {state.nameMatches.map((m, i) => (
                <button
                  key={`${m.path}:${i}`}
                  type="button"
                  className="w-full flex items-center gap-2 px-3 py-1.5 border-b border-separator last:border-b-0 hover:bg-control-subtle outline-none text-left"
                  onClick={() => {
                    onNavigate(m.isDir ? m.path : parentDir(m.path));
                    onClose();
                  }}
                >
                  {m.isDir ? (
                    <FolderIcon className="size-3.5 shrink-0 text-tertiary" />
                  ) : (
                    <SearchIcon className="size-3.5 shrink-0 text-tertiary" />
                  )}
                  <Text variant="small" truncate className="font-mono">
                    {m.path}
                  </Text>
                </button>
              ))}
            </ScrollArea>
          );
        break;
      }
      results =
        state.matches.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <Text variant="small" color="tertiary">
              No matches found.
            </Text>
          </div>
        ) : (
          <ScrollArea className="h-full">
            {state.matches.map((m, i) => (
              <div
                key={`${m.path}:${m.line}:${i}`}
                className="flex items-center gap-1 pr-2 border-b border-separator last:border-b-0 hover:bg-control-subtle focus-within:bg-control-subtle"
              >
                <button
                  type="button"
                  className="flex-1 min-w-0 flex flex-col items-start gap-0.5 px-3 py-1.5 outline-none text-left"
                  onClick={() => {
                    onOpenMatch(m);
                    onClose();
                  }}
                >
                  <Text variant="small-strong" truncate className="w-full font-mono">
                    {m.path}:{m.line}
                  </Text>
                  <Text variant="small" color="tertiary" truncate className="w-full font-mono">
                    {m.snippet}
                  </Text>
                </button>
                <Button
                  variant="transparent"
                  size="small"
                  iconOnly
                  aria-label={`Show ${m.path} in its folder`}
                  title="Show in folder"
                  onClick={() => {
                    onNavigate(parentDir(m.path));
                    onClose();
                  }}
                >
                  <FolderIcon className="size-3.5" />
                </Button>
              </div>
            ))}
          </ScrollArea>
        );
      break;
  }

  return (
    <PaneDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Search in ${rootPath}`}
      size="large"
      footer={
        <PaneDialogClose asChild>
          <Button variant="filled">Done</Button>
        </PaneDialogClose>
      }
    >
      <div className="px-4 py-3 flex flex-col gap-3">
        <div className="flex items-center gap-1" aria-label="Search type">
          <Button
            variant={kind === "names" ? "filled" : "transparent"}
            size="small"
            onClick={() => {
              setKind("names");
              setState({ status: "idle" });
            }}
          >
            Names
          </Button>
          {supportsContent && (
            <Button
              variant={kind === "contents" ? "filled" : "transparent"}
              size="small"
              onClick={() => {
                setKind("contents");
                setState({ status: "idle" });
              }}
            >
              Contents
            </Button>
          )}
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            runSearch();
          }}
        >
          <Input
            autoFocus
            aria-label="Text to search for"
            placeholder={kind === "names" ? "File or folder name…" : "Text to search for…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="font-mono text-xs"
          />
          {running ? (
            <Button variant="filled" onClick={cancelSearch}>
              Cancel
            </Button>
          ) : (
            <Button variant="accent" type="submit" disabled={!query.trim()}>
              <SearchIcon className="size-3.5" />
              Search
            </Button>
          )}
        </form>

        <div className="border border-separator rounded-medium h-72 overflow-hidden" aria-live="polite">
          {results}
        </div>

        {state.status === "done" && state.truncated && (
          <Text variant="small" color="tertiary">
            Showing the first {state.matches.length} matches — narrow your search for a complete picture.
          </Text>
        )}
      </div>
    </PaneDialog>
  );
}
