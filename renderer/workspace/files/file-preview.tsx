import { useQuery } from "@tanstack/react-query";
import { Button, ScrollArea, Text } from "@renderer/lib/ui";
import { Loader2Icon, FileIcon, AlertCircleIcon } from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { friendlyFsError } from "@shared/error-message";
import type { FsEntry } from "@shared/ipc-contract";
import { PaneDialog, PaneDialogClose } from "./pane-dialog";

interface FilePreviewProps {
  mode: "local" | "remote";
  sessionId: string;
  entry: FsEntry;
  onClose: () => void;
}

/**
 * Quick Look-style read-only preview of a text file's contents. One way out:
 * Done, which has focus, so Space (the key that opened it) closes it again.
 */
export function FilePreview({ mode, sessionId, entry, onClose }: FilePreviewProps) {
  const query = useQuery({
    queryKey: ["preview", mode, sessionId, entry.path],
    queryFn: () =>
      mode === "local"
        ? ipc.local.readFile({ path: entry.path })
        : ipc.remote.readFile({ sessionId, path: entry.path }),
    retry: 0,
    staleTime: 0,
  });

  return (
    <PaneDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={entry.name}
      size="large"
      footer={
        <PaneDialogClose asChild>
          <Button variant="accent" autoFocus>
            Done
          </Button>
        </PaneDialogClose>
      }
    >
      <div className="h-[55vh] min-h-0 flex flex-col p-3">
        {query.isPending ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2Icon className="size-5 animate-spin text-tertiary" aria-label="Loading" />
          </div>
        ) : query.isError ? (
          <div role="alert" className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center">
            <AlertCircleIcon className="size-5 text-tertiary" aria-hidden="true" />
            <Text color="secondary" variant="small" className="select-text">
              {friendlyFsError(query.error).title}
            </Text>
            <Button variant="filled" size="small" onClick={() => void query.refetch()}>
              Try Again
            </Button>
          </div>
        ) : query.data.isBinary ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-center p-6">
            <FileIcon className="size-8 text-tertiary" aria-hidden="true" />
            <Text color="secondary">This looks like a binary file and can't be previewed as text.</Text>
          </div>
        ) : query.data.text.length === 0 ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <Text color="secondary">This file is empty.</Text>
          </div>
        ) : (
          <ScrollArea className="flex-1 min-h-0 rounded-medium bg-control-subtle/40 border border-separator">
            <pre className="p-3 text-xs font-mono leading-relaxed whitespace-pre text-primary select-text">
              {query.data.text}
            </pre>
          </ScrollArea>
        )}
        {query.data?.truncated && (
          <Text color="tertiary" variant="small" className="pt-2">
            Preview truncated — showing the first part of a large file.
          </Text>
        )}
      </div>
    </PaneDialog>
  );
}
