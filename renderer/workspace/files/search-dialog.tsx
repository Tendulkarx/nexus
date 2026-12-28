import * as React from "react";
import { Button, Input, Text, ScrollArea } from "@renderer/lib/ui";
import { SearchIcon, Loader2Icon, AlertCircleIcon, FolderIcon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { friendlyFsError } from "@shared/error-message";
import type { SearchMatch } from "@shared/ipc-contract";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";

interface SearchDialogProps {
  sessionId: string;
  rootPath: string;
  onClose: () => void;
  /** Opens the file in the editor at the matching line. */
  onOpenMatch: (match: SearchMatch) => void;
  /** Shows the file's folder in the pane instead. */
  onNavigate: (path: string) => void;
}

function parentDir(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx <= 0 ? "/" : filePath.slice(0, idx);
}

type SearchState =
  | { status: "idle" }
  | { status: "running"; run: number }
  | { status: "done"; matches: SearchMatch[]; truncated: boolean }
  | { status: "error"; message: string }
  | { status: "canceled" };

/**
 * Recursive content search within the current remote directory — sftp/ssh
 * sessions only (see remote-search.ts). A running search can be cancelled:
 * remote:search has no abort, so the remote command finishes on its own and
 * its result is ignored.
 */
export function SearchDialog({ sessionId, rootPath, onClose, onOpenMatch, onNavigate }: SearchDialogProps) {
  const [query, setQuery] = React.useState("");
  const [state, setState] = React.useState<SearchState>({ status: "idle" });
  const runRef = React.useRef(0);
  const running = state.status === "running";

  // Closing the dialog counts as cancelling: a late result has nowhere to go.
  React.useEffect(
    () => () => {
      runRef.current++;
    },
    [],
  );

  function runSearch() {
    const trimmed = query.trim();
    if (!trimmed || running) return;
    const run = ++runRef.current;
    setState({ status: "running", run });
    ipc.remote
      .search({ sessionId, path: rootPath, query: trimmed })
      .then((data) => {
        if (runRef.current === run) setState({ status: "done", matches: data.matches, truncated: data.truncated });
      })
      .catch((err) => {
        if (runRef.current === run) setState({ status: "error", message: friendlyFsError(err).title });
      });
  }

  function cancelSearch() {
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
            Searches file contents recursively within this folder.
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
            placeholder="Text to search for…"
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
