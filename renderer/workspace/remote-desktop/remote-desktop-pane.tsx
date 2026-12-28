/**
 * Remote Desktop (RDP) pane. Renders NO pixels itself — the actual
 * session is drawn by a native NSView the main process composites directly
 * into the BrowserWindow (see native/nexus-display-host), for full native
 * rendering performance instead of a web-canvas relay. The desktop area is a
 * transparent placeholder whose bounds are reported to main so it can
 * position/size that native view to exactly cover it.
 *
 * Because the native view is a Cocoa view above the whole web page, not part
 * of the DOM, it ignores CSS stacking: it would cover this pane's own status
 * panel and every dialog, palette or menu. So the pane shows it only while
 * the session is connected, the pane is in view, and no DOM overlay is open
 * (lib/native-overlay-store.ts), and hides it through display:setVisible
 * otherwise.
 *
 * Unmounting detaches the view (display:detach) without ending the
 * connection, so popping the session out into its own window moves the live
 * desktop instead of reconnecting. Closing the tab ends it (session:disconnect).
 */
import * as React from "react";
import {
  ChevronDownIcon,
  KeyboardIcon,
  Loader2Icon,
  MaximizeIcon,
  MinimizeIcon,
  MonitorIcon,
  RefreshCwIcon,
  ScalingIcon,
  UnplugIcon,
} from "lucide-react";
import { ipc } from "@renderer/lib/ipc";
import { useNativeOverlayCount } from "@renderer/lib/native-overlay-store";
import { getPreferences } from "@renderer/lib/preferences";
import { AlertDialog, Button, Text, toast } from "@renderer/lib/ui";
import {
  DISPLAY_RESOLUTIONS,
  desktopProblemMessage,
  resolutionLabel,
  type DisplayResolution,
} from "@shared/display-resolution";
import type {
  DisplayBounds,
  DisplayDesktopEvent,
  DisplaySessionState,
  DisplayTrustPromptEvent,
  SessionInfo,
} from "@shared/ipc-contract";
import { desktopShouldTakeFocus } from "./desktop-focus";
import { displayIpc, ipcErrorMessage } from "./display-ipc";

interface RemoteDesktopPaneProps {
  session: SessionInfo;
}

function statusLine(state: DisplaySessionState, host: string): string {
  switch (state) {
    case "connecting":
      return `Connecting to ${host}…`;
    case "connected":
      return `Connected to ${host}`;
    case "error":
      return "Connection failed";
    case "closed":
      return "Disconnected";
  }
}

export function RemoteDesktopPane({ session }: RemoteDesktopPaneProps) {
  const { sessionId } = session;
  const rootRef = React.useRef<HTMLDivElement>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const connectedRef = React.useRef(false);
  const [state, setState] = React.useState<DisplaySessionState>("connecting");
  const [message, setMessage] = React.useState<string | undefined>(undefined);
  const [trustPrompt, setTrustPrompt] = React.useState<DisplayTrustPromptEvent | null>(null);
  // Main owns the choice (it outlives this pane, e.g. across a pop-out); this is its last word.
  const [desktop, setDesktop] = React.useState<Omit<DisplayDesktopEvent, "sessionId">>(() => ({
    resolution: getPreferences().remoteDesktop.rdpResolution,
    width: null,
    height: null,
    problem: null,
  }));
  const [inView, setInView] = React.useState(true);
  const [fullScreen, setFullScreen] = React.useState(false);
  const overlayCount = useNativeOverlayCount();

  const readBounds = React.useCallback((): DisplayBounds | null => {
    const el = containerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }, []);

  /** Starts the session, takes over the running one, or with `restart` replaces it. */
  const connect = React.useCallback(
    (restart: boolean) => {
      const bounds = readBounds();
      if (!bounds) return;
      connectedRef.current = true;
      const resolution = getPreferences().remoteDesktop.rdpResolution;
      void ipc.display.connect({ sessionId, bounds, resolution, restart }).catch((err) => {
        if (!connectedRef.current) return; // unmounted meanwhile
        setState("error");
        setMessage(ipcErrorMessage(err));
      });
    },
    [sessionId, readBounds],
  );

  const sendBounds = React.useCallback(() => {
    const bounds = readBounds();
    if (!bounds) return;
    if (!connectedRef.current) {
      connect(false);
    } else if (bounds.width > 0 && bounds.height > 0) {
      // A hidden tab reports a zero rect; the view is hidden through setVisible instead.
      void ipc.display.resize({ sessionId, bounds }).catch(() => {});
    }
  }, [sessionId, readBounds, connect]);

  React.useEffect(() => {
    return displayIpc.onDesktop(({ sessionId: id, ...next }) => {
      if (id === sessionId) setDesktop(next);
    });
  }, [sessionId]);

  React.useEffect(() => {
    return ipc.display.onStatus(({ sessionId: id, state: newState, message: newMessage }) => {
      if (id !== sessionId) return;
      setState(newState);
      setMessage(newMessage);
      // Every status ends the last prompt; one that is still open is sent again after it.
      setTrustPrompt(null);
    });
  }, [sessionId]);

  React.useEffect(() => {
    return ipc.display.onTrustPrompt((event) => {
      if (event.sessionId === sessionId) setTrustPrompt(event);
    });
  }, [sessionId]);

  const respondToTrustPrompt = React.useCallback(
    ({ promptId }: DisplayTrustPromptEvent, trusted: boolean) => {
      // Only this prompt: a newer one may have arrived since the dialog was drawn.
      setTrustPrompt((current) => (current?.promptId === promptId ? null : current));
      void ipc.display.trustDecision({ sessionId, promptId, trusted }).catch((err) => {
        toast.error("Couldn't save the certificate decision", { description: ipcErrorMessage(err) });
      });
    },
    [sessionId],
  );

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const resizeObserver = new ResizeObserver(() => sendBounds());
    resizeObserver.observe(el);

    const intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        setInView(entry.isIntersecting);
        sendBounds();
      },
      { threshold: 0 },
    );
    intersectionObserver.observe(el);

    // Moving to a display with another pixel density changes the Retina size
    // without changing the pane's. The query only matches the current density,
    // so it's renewed after each change.
    let density: MediaQueryList;
    const watchDensity = () => {
      density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      density.addEventListener("change", onDensityChange, { once: true });
    };
    const onDensityChange = () => {
      sendBounds();
      watchDensity();
    };
    watchDensity();

    // Initial connect (or, if the session is already running in another
    // window, moving its view here) — fires once on mount before any observer.
    sendBounds();

    return () => {
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      density.removeEventListener("change", onDensityChange);
      if (connectedRef.current) {
        // Keeps the connection: closing the tab ends it via session:disconnect.
        void displayIpc.detach({ sessionId }).catch(() => {});
        connectedRef.current = false;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- connect/detach keyed to session identity only, sendBounds is stable per session
  }, [sessionId]);

  // The native view covers everything in the window, so it's shown only when
  // nothing in the DOM needs to be on top of it.
  const nativeVisible = state === "connected" && inView && overlayCount === 0;
  React.useEffect(() => {
    const focus = nativeVisible && desktopShouldTakeFocus(document.activeElement, rootRef.current);
    void displayIpc.setVisible({ sessionId, visible: nativeVisible, focus }).catch(() => {});
  }, [sessionId, nativeVisible]);

  React.useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onChange = () => setFullScreen(document.fullscreenElement === root);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  function toggleFullScreen() {
    // The whole pane goes full screen, toolbar included, because Esc is
    // delivered to the remote desktop rather than the page.
    if (fullScreen) void document.exitFullscreen().catch(() => {});
    else void rootRef.current?.requestFullscreen().catch(() => {});
  }

  function reconnect() {
    setState("connecting");
    setMessage(undefined);
    setTrustPrompt(null);
    connect(true);
  }

  async function chooseResolution() {
    // A native menu: a DOM one would be covered by the native view.
    const { commandId } = await window.nexusAPI.Menu.popup({
      items: DISPLAY_RESOLUTIONS.map((r, i) => ({
        label: `${r === desktop.resolution ? "✓ " : ""}${resolutionLabel(r)}`,
        commandId: i,
      })),
    });
    const resolution: DisplayResolution | undefined = commandId === null ? undefined : DISPLAY_RESOLUTIONS[commandId];
    if (!resolution) return;
    try {
      await displayIpc.setResolution({ sessionId, resolution });
    } catch (err) {
      toast.error("Couldn't change the resolution", { description: ipcErrorMessage(err) });
    }
  }

  function disconnect() {
    void ipc.display.disconnect({ sessionId }).catch((err) => {
      setState("error");
      setMessage(ipcErrorMessage(err));
    });
  }

  const connected = state === "connected";
  const live = state === "connecting" || connected;

  return (
    <div ref={rootRef} className="h-full flex flex-col bg-[var(--bg)]">
      <div className="flex flex-wrap items-center gap-1 px-3 py-1.5 border-b border-separator shrink-0">
        <Text variant="small" color="secondary" className="mr-auto truncate">
          {statusLine(state, session.host)}
          {connected && desktop.width !== null && ` · ${desktop.width}×${desktop.height}`}
        </Text>
        <Button
          variant="transparent"
          size="small"
          className="gap-1.5"
          aria-haspopup="menu"
          aria-label={`Resolution: ${resolutionLabel(desktop.resolution)}`}
          onClick={() => void chooseResolution()}
        >
          <ScalingIcon className="size-3.5" /> {resolutionLabel(desktop.resolution)}
          <ChevronDownIcon className="size-3.5 text-tertiary" />
        </Button>
        <Button variant="transparent" size="small" className="gap-1.5" onClick={reconnect}>
          <RefreshCwIcon className="size-3.5" /> Reconnect
        </Button>
        <Button
          variant="transparent"
          size="small"
          className="gap-1.5"
          disabled={!connected}
          onClick={() => void displayIpc.sendCtrlAltDel({ sessionId }).catch(() => {})}
        >
          <KeyboardIcon className="size-3.5" /> Ctrl+Alt+Del
        </Button>
        <Button
          variant={fullScreen ? "filled" : "transparent"}
          size="small"
          className="gap-1.5"
          aria-pressed={fullScreen}
          onClick={toggleFullScreen}
        >
          {fullScreen ? <MinimizeIcon className="size-3.5" /> : <MaximizeIcon className="size-3.5" />}
          {fullScreen ? "Exit Full Screen" : "Full Screen"}
        </Button>
        <Button variant="transparent" size="small" className="gap-1.5" disabled={!live} onClick={disconnect}>
          <UnplugIcon className="size-3.5" /> Disconnect
        </Button>
      </div>

      {connected && desktop.problem && (
        <div role="status" className="flex items-center gap-2 border-b border-separator px-3 py-1.5 shrink-0">
          <Text variant="small" color="secondary" className="mr-auto">
            {desktopProblemMessage(desktop.problem)}
          </Text>
          {desktop.problem !== "tooLarge" && (
            <Button variant="filled" size="small" onClick={reconnect}>
              Reconnect
            </Button>
          )}
        </div>
      )}

      <div className="relative flex-1 min-h-0 bg-black">
        {/* The native view is composited by macOS at this element's bounds — this div is intentionally transparent/empty. */}
        <div ref={containerRef} className="absolute inset-0" />

        {state === "connecting" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
            <Loader2Icon className="size-6 animate-spin text-tertiary" aria-hidden="true" />
            <Text color="secondary">Connecting to {session.host}…</Text>
          </div>
        )}

        {(state === "error" || state === "closed") && (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div
              role="alert"
              className="flex max-w-md flex-col items-center gap-3 rounded-card border border-separator bg-popover p-5 text-center shadow-xl"
            >
              <MonitorIcon
                className={state === "error" ? "size-6 text-support-red" : "size-6 text-tertiary"}
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-primary">
                {state === "error" ? `Not connected to ${session.host}` : `Disconnected from ${session.host}`}
              </p>
              {state === "error" && (
                <p className="text-sm text-secondary">{message || "The Remote Desktop connection failed."}</p>
              )}
              <Button variant="accent" size="small" className="gap-1.5" onClick={reconnect}>
                <RefreshCwIcon className="size-3.5" /> Reconnect
              </Button>
            </div>
          </div>
        )}
      </div>

      {trustPrompt && !trustPrompt.changed && (
        <AlertDialog
          key={trustPrompt.promptId}
          open
          onOpenChange={(open) => {
            if (!open) respondToTrustPrompt(trustPrompt, false);
          }}
          title="Verify Remote Desktop Certificate"
          description={`Nexus hasn't connected to ${session.host} before. Its certificate fingerprint is:\n\n${trustPrompt.fingerprint}\n\nTrust this certificate and continue connecting?`}
          confirmLabel="Trust & Connect"
          confirmVariant="accent"
          onConfirm={() => respondToTrustPrompt(trustPrompt, true)}
        />
      )}

      {trustPrompt && trustPrompt.changed && (
        <AlertDialog
          key={trustPrompt.promptId}
          open
          onOpenChange={(open) => {
            if (!open) respondToTrustPrompt(trustPrompt, false);
          }}
          title="Certificate Changed — Possible Security Risk"
          description={`The certificate presented by ${session.host} has changed since you last connected and trusted it.\n\nPreviously trusted:\n${trustPrompt.previousFingerprint}\n\nNow presenting:\n${trustPrompt.fingerprint}\n\nThis can mean the server was reinstalled or its certificate was rotated — or it can mean someone is intercepting your connection. Only continue if you're sure this is expected.`}
          confirmLabel="I understand the risk — Connect Anyway"
          confirmVariant="destructive"
          danger
          onConfirm={() => respondToTrustPrompt(trustPrompt, true)}
        />
      )}
    </div>
  );
}
