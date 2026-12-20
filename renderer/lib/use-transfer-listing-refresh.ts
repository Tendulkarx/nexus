/**
 * Refreshes the folder listing a transfer changed once it finishes (or fails
 * or is cancelled — a partial file may be left behind), debounced per folder
 * so "download 500 items" refetches the destination once, not 500 times.
 * Mount once per window, under its QueryClientProvider (AppShell and the
 * popped-out session window do).
 */
import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { createKeyedDebouncer } from "./keyed-debounce";
import { listingChangedBy, normalizeDir } from "./transfer-store";
import { onTransferFinished } from "./use-transfers";

const DEBOUNCE_MS = 300;

type Target = ReturnType<typeof listingChangedBy>;

/** Whether a listing query (FilePane's ["local", path] / ["remote", sessionId, path]) shows `target`. */
export function isListingOf(queryKey: QueryKey, target: Target): boolean {
  if (target.side === "local") {
    return queryKey[0] === "local" && typeof queryKey[1] === "string" && normalizeDir(queryKey[1]) === target.dir;
  }
  return (
    queryKey[0] === "remote" &&
    queryKey[1] === target.sessionId &&
    typeof queryKey[2] === "string" &&
    normalizeDir(queryKey[2]) === target.dir
  );
}

export function useTransferListingRefresh(): void {
  const qc = useQueryClient();
  React.useEffect(() => {
    const refresh = createKeyedDebouncer<Target>(DEBOUNCE_MS, (target) => {
      void qc.invalidateQueries({ predicate: (query) => isListingOf(query.queryKey, target) });
    });
    const off = onTransferFinished((item) => {
      const target = listingChangedBy(item);
      const key = target.side === "local" ? `local:${target.dir}` : `remote:${target.sessionId}:${target.dir}`;
      refresh.trigger(key, target);
    });
    return () => {
      off();
      refresh.cancel();
    };
  }, [qc]);
}
