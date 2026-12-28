/**
 * Standalone window body for a single popped-out session: no tab strip, no
 * connection manager — just that session's WorkspaceView. The sessionId comes
 * from the window's URL (?sessionId=...) rather than app shell state, since
 * this is a separate renderer realm from the main window (see
 * main/windows/session-window.ts). A reconnect in place swaps in a new
 * session id; the window follows it and keeps the same WorkspaceView mounted.
 */
import * as React from "react";
import { useTheme } from "@renderer/lib/hooks";
import { setSession, getSession } from "@renderer/lib/sessions";
import { ipc } from "@renderer/lib/ipc";
import { Button, Text } from "@renderer/lib/ui";
import { WorkspaceView } from "@renderer/workspace/workspace-view";
import { getReplacement, subscribeOpenSessions } from "@renderer/lib/open-sessions-store";
import { useTransferListingRefresh } from "@renderer/lib/use-transfer-listing-refresh";
import { MENU_ACTIONS, MENU_ACTION_EVENT, dispatchSplit, type MenuActionEventDetail } from "@renderer/lib/menu-events";
import {
  applyTerminalZoom,
  disconnectSession,
  duplicateSession,
  reconnectSession,
} from "@renderer/lib/session-actions";
import { SessionPromptsHost } from "@renderer/lib/session-prompts";

function getSessionIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("sessionId");
}

export function SessionWindowView() {
  useTheme();
  useTransferListingRefresh();

  const [sessionId, setSessionId] = React.useState(getSessionIdFromUrl);
  const [status, setStatus] = React.useState<"loading" | "ready" | "not-found">("loading");
  const sessionIdRef = React.useRef(sessionId);
  sessionIdRef.current = sessionId;

  React.useEffect(() => {
    if (!sessionId) {
      setStatus("not-found");
      return;
    }
    if (getSession(sessionId)) {
      setStatus("ready");
      return;
    }
    let canceled = false;
    ipc.session
      .list()
      .then((sessions) => {
        if (canceled) return;
        const info = sessions.find((s) => s.sessionId === sessionId);
        if (info) {
          setSession(info);
          setStatus("ready");
        } else {
          setStatus("not-found");
        }
      })
      .catch(() => {
        if (!canceled) setStatus("not-found");
      });
    return () => {
      canceled = true;
    };
  }, [sessionId]);

  // Same fan-out as AppShell: menu actions become a window DOM event for feature code. The Session
  // menu, splits and text size act on this window's session; Duplicate opens the copy in its own window.
  React.useEffect(
    () =>
      window.nexusAPI.ipc.on("menu:action", (_event, raw) => {
        const action = String(raw);
        window.dispatchEvent(new CustomEvent<MenuActionEventDetail>(MENU_ACTION_EVENT, { detail: { action } }));
        const id = sessionIdRef.current;
        switch (action) {
          case MENU_ACTIONS.splitRight:
          case MENU_ACTIONS.splitDown:
            dispatchSplit(action);
            break;
          case MENU_ACTIONS.zoomIn:
          case MENU_ACTIONS.zoomOut:
          case MENU_ACTIONS.zoomReset:
            applyTerminalZoom(action);
            break;
          case MENU_ACTIONS.reconnect:
            if (id) void reconnectSession(id, { confirm: true });
            break;
          case MENU_ACTIONS.disconnect:
            if (id) void disconnectSession(id);
            break;
          case MENU_ACTIONS.duplicateSession:
            if (id) void duplicateSession(id, "window");
            break;
        }
      }),
    [],
  );

  // The open-sessions store's change event is the cue to check on this window's session: a
  // reconnect in place swaps in a new id (follow it); otherwise a session gone from lib/sessions.ts
  // means it closed, so the window stops rendering it without polling.
  React.useEffect(() => {
    if (status !== "ready" || !sessionId) return;
    const check = () => {
      const replacement = getReplacement(sessionId);
      if (replacement && getSession(replacement)) setSessionId(replacement);
      else if (!getSession(sessionId)) setStatus("not-found");
    };
    check();
    return subscribeOpenSessions(check);
  }, [status, sessionId]);

  if (status !== "ready" || !sessionId) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3">
        <div className="drag-region fixed top-0 left-0 right-0 h-13" />
        <Text color="secondary">
          {status === "loading" ? "Loading session…" : "Session not found — it may have disconnected"}
        </Text>
        {status === "not-found" && <Button onClick={() => window.close()}>Close Window</Button>}
      </div>
    );
  }

  return (
    <div className="h-full bg-shell px-1.5 pb-1.5" data-vibrant-sidebar="">
      <WorkspaceView sessionId={sessionId} />
      <SessionPromptsHost />
    </div>
  );
}
