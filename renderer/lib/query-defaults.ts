/**
 * React Query defaults for every window. Directory listings and most other
 * IPC-backed data change only when something in the app changes them, and
 * those paths invalidate explicitly (mutations, finished transfers via
 * use-transfer-listing-refresh.ts, the Refresh button). So data stays fresh
 * for 30 s and isn't refetched just because the window regained focus —
 * which, with every pane of every hidden tab mounted, used to mean a burst of
 * readdirs on each ⌘-Tab. Queries that need polling or focus refetch opt in.
 */
import type { QueryClientConfig } from "@tanstack/react-query";

export const QUERY_DEFAULTS: NonNullable<NonNullable<QueryClientConfig["defaultOptions"]>["queries"]> = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
};
