/**
 * useConnect(): the shared connect flow (connect-store.ts) for components,
 * plus which connects are in flight. Used by ConnectionManagerView, the
 * command palette and Quick Connect so they behave the same.
 */
import * as React from "react";
import { connectInline, connectProfile, getConnectState, subscribeConnect } from "./connect-store";

export function useConnect() {
  const { connecting } = React.useSyncExternalStore(subscribeConnect, getConnectState);
  return {
    /** Connect a saved profile; asks for a password first if needed, reports failures itself. */
    connect: connectProfile,
    /** Connect an unsaved (Quick Connect) profile. */
    connectInline,
    isConnecting: (profileId: string) => connecting.has(profileId),
    /** True while any connect is in flight. */
    anyConnecting: connecting.size > 0,
  };
}
