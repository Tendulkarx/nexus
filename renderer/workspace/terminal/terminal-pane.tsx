import * as React from "react";
import { createPortal, flushSync } from "react-dom";
import { Terminal } from "@xterm/xterm";
import type { IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { ipc } from "@renderer/lib/ipc";
import type { CommandSnippet, SessionInfo } from "@shared/ipc-contract";
import { errorMessage } from "@shared/error-message";
import { Text, Button, AlertDialog, Dialog, Input, Field, toast } from "@renderer/lib/ui";
import { describeMacro, MacroRecorder, playMacro, type MacroStep } from "@shared/macros";
import { cn } from "@renderer/lib/cn";
import { RefreshCwIcon, ListIcon, RadioTowerIcon, XIcon, CircleIcon, SquareIcon } from "lucide-react";
import { SnippetLibraryDialog } from "./snippet-library-dialog";
import {
  useBroadcastGroup,
  joinBroadcastGroup,
  leaveBroadcastGroup,
  registerTerminal,
  unregisterTerminal,
  getBroadcastTargets,
  shouldWarnBeforeBroadcast,
  acknowledgeBroadcastWarning,
} from "@renderer/lib/terminal-broadcast-store";
import { parseOsc7Cwd } from "./osc7";
import { reportRemoteCwd } from "@renderer/lib/remote-cwd-store";
import { OB_DARK_THEME } from "./terminal-theme";
import { attachHighlighter, compileRules, type CompiledRule, type Highlighter } from "./highlighter";
import { attachGpuRenderer, type GpuRenderer } from "./gpu-renderer";
import { onTerminalData, onTerminalExit } from "./terminal-events";
import { getPreferences, usePreferences } from "@renderer/lib/preferences";
import { terminalFontStack, type AppPreferences } from "@shared/preferences";
import { AckBatcher, TERMINAL_ACK_BATCH } from "@shared/flow-control";
import { useStableCallback } from "@renderer/lib/use-stable-callback";
import { registerPane, type PaneRegistration } from "@renderer/workspace/files/pane-registry";
import { confirmLiveClose } from "@renderer/lib/session-prompts";
import { RESET_TERMINAL_PROMPT } from "@renderer/lib/close-confirmation";
import { shouldOpenLink } from "./terminal-links";
import { buildTerminalMenu, commandFor, type TerminalMenuCommand } from "./terminal-context-menu";
import { TerminalFindBar } from "./terminal-find-bar";
import type { SplitDirection } from "./terminal-layout";

interface TerminalPaneProps {
  session: SessionInfo;
  paneId: string;
  isVisible: boolean;
  /** Split panes get a compact header (who, Broadcast, close); a lone pane has none. */
  showHeader: boolean;
  /** The terminal tab bar's action slot, given to the active pane of each tab; null otherwise. */
  toolbarSlot: HTMLElement | null;
  /** The close item's label ("Close Pane", "Close Tab"), or null when this pane can't close on its own. */
  closeLabel: string | null;
  /** Closes this pane (TerminalTabs asks first when its shell is running). */
  onClose: () => void;
  canSplitRight: boolean;
  canSplitDown: boolean;
  onSplit: (direction: SplitDirection) => void;
  /** Reports whether this pane has a running shell, so closing its tab can ask first. */
  onLiveChange: (paneId: string, live: boolean) => void;
  /** Set while the terminal is collapsed: brings it back. */
  onExpand?: () => void;
}

function xtermOptions(t: AppPreferences["terminal"]) {
  return {
    fontFamily: terminalFontStack(t.fontFamily),
    fontSize: t.fontSize,
    lineHeight: t.lineHeight,
    cursorStyle: t.cursorStyle,
    cursorBlink: t.cursorBlink,
    scrollback: t.scrollback,
  };
}

/** ⌥⌘K: Clear Scrollback (⌘K stays the command palette). */
function isClearScrollbackKey(e: KeyboardEvent): boolean {
  return e.type === "keydown" && e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyK";
}

async function pasteInto(term: Terminal) {
  try {
    const text = await navigator.clipboard.readText();
    if (text) term.paste(text);
  } catch {
    // Clipboard read refused: fall back to the browser's own paste into xterm's textarea.
    term.focus();
    document.execCommand("paste");
  }
}

export function TerminalPane({
  session,
  paneId,
  isVisible,
  showHeader,
  toolbarSlot,
  closeLabel,
  onClose,
  canSplitRight,
  canSplitDown,
  onSplit,
  onLiveChange,
  onExpand,
}: TerminalPaneProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const registrationRef = React.useRef<PaneRegistration | null>(null);
  const termRef = React.useRef<Terminal | null>(null);
  const fitAddonRef = React.useRef<FitAddon | null>(null);
  const terminalIdRef = React.useRef<string | null>(null);
  const offDataRef = React.useRef<(() => void) | null>(null);
  const offExitRef = React.useRef<(() => void) | null>(null);
  const acksRef = React.useRef<AckBatcher | null>(null);
  const gpuRef = React.useRef<GpuRenderer | null>(null);
  const isVisibleRef = React.useRef(isVisible);
  isVisibleRef.current = isVisible;
  const oscHandlerRef = React.useRef<IDisposable | null>(null);
  const highlighterRef = React.useRef<Highlighter | null>(null);
  const highlightRef = React.useRef<{ enabled: boolean; rules: CompiledRule[] }>({ enabled: false, rules: [] });
  const [search, setSearch] = React.useState<SearchAddon | null>(null);
  const [isClosed, setIsClosed] = React.useState(false);
  const [exitCode, setExitCode] = React.useState<number | null>(null);
  /** Why terminal:open failed, shown in the pane with a Retry button. */
  const [openError, setOpenError] = React.useState<string | null>(null);
  const [isInitializing, setIsInitializing] = React.useState(true);
  const [showSnippets, setShowSnippets] = React.useState(false);
  const [terminalId, setTerminalId] = React.useState<string | null>(null);
  const [confirmBroadcast, setConfirmBroadcast] = React.useState(false);
  /** Find bar: open while non-zero; bumped by each ⌘F so an open bar refocuses its field. */
  const [findSignal, setFindSignal] = React.useState(0);
  /** Set while recording a macro; terminal input is copied into it. */
  const recorderRef = React.useRef<MacroRecorder | null>(null);
  const [isRecording, setIsRecording] = React.useState(false);
  /** A finished recording waiting for a name. */
  const [unsavedMacro, setUnsavedMacro] = React.useState<MacroStep[] | null>(null);
  const [macroName, setMacroName] = React.useState("");
  const playbackRef = React.useRef<AbortController | null>(null);
  const [playingMacro, setPlayingMacro] = React.useState<string | null>(null);

  const broadcastGroup = useBroadcastGroup();
  const isBroadcastMember = terminalId !== null && broadcastGroup.has(terminalId);
  const isLive = terminalId !== null && !isClosed;

  const initTerminal = React.useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;

    // Clean up any previous instance (Reset / Reopen / reconnect in place): its backend shell, routing and xterm.
    teardown();

    // Font, cursor and scrollback come from Settings › Terminal (defaults: a Nerd Font, so prompt glyphs render).
    const term = new Terminal({
      ...xtermOptions(getPreferences().terminal),
      drawBoldTextInBrightColors: false,
      theme: OB_DARK_THEME,
      // Decorations (highlight rules, search matches) are still behind xterm's proposed-API flag.
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);
    // ⌘-click opens a link, so a plain click or drag still selects text.
    term.loadAddon(
      new WebLinksAddon(
        (event, uri) => {
          if (shouldOpenLink(event, uri)) window.open(uri);
        },
        {
          hover: () => container.setAttribute("title", "⌘-click to open link"),
          leave: () => container.removeAttribute("title"),
        },
      ),
    );
    term.attachCustomKeyEventHandler((e) => {
      if (!isClearScrollbackKey(e)) return true;
      term.clear();
      return false;
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    setSearch(searchAddon);
    setFindSignal(0);

    // OSC 7 (`ESC ]7;file://host/path ESC \`) is how shells report their cwd —
    // main/services/shell-integration.ts injects a hook that emits it on every
    // prompt for bash/zsh. Following it drives the remote file pane's cwd.
    oscHandlerRef.current = term.parser.registerOscHandler(7, (data) => {
      const path = parseOsc7Cwd(data);
      if (path) reportRemoteCwd(session.sessionId, path);
      return true;
    });

    term.open(container);
    if (isVisibleRef.current) gpuRef.current = attachGpuRenderer(term);
    highlighterRef.current = attachHighlighter(term, () => highlightRef.current);
    highlighterRef.current.setVisible(isVisibleRef.current);
    // Copy on select only when Settings › Terminal turns it on (off by default).
    term.onSelectionChange(() => {
      if (!getPreferences().terminal.copyOnSelect) return;
      const selection = term.getSelection();
      if (selection) void navigator.clipboard.writeText(selection).catch(() => {});
    });
    fitAddon.fit();

    const { cols, rows } = term;

    setIsInitializing(true);
    setIsClosed(false);
    setExitCode(null);
    setOpenError(null);

    try {
      const { terminalId: newTerminalId } = await ipc.terminal.open({
        sessionId: session.sessionId,
        cols,
        rows,
      });
      // Unmounted (or re-initialised) while terminal:open was in flight — e.g.
      // StrictMode's double mount, or closing a tab right away. The cleanup
      // couldn't close this backend terminal because it didn't have its id
      // yet, so close it here instead of wiring it to a disposed xterm.
      if (termRef.current !== term) {
        void ipc.terminal.close({ terminalId: newTerminalId }).catch(() => {});
        return;
      }
      terminalIdRef.current = newTerminalId;
      registerTerminal(newTerminalId);
      setTerminalId(newTerminalId);

      // The pane may have changed size while the shell was opening (a new split settles after mount),
      // and the ResizeObserver skips panes that have no terminal yet.
      fitAddon.fit();
      if (term.cols !== cols || term.rows !== rows) {
        void ipc.terminal.resize({ terminalId: newTerminalId, cols: term.cols, rows: term.rows }).catch(() => {});
      }

      // Output: ack each chunk once xterm has parsed it, so main can pause a flooding shell (shared/flow-control.ts).
      const acks = new AckBatcher(TERMINAL_ACK_BATCH, (bytes) =>
        ipc.terminal.ack({ terminalId: newTerminalId, bytes }),
      );
      acksRef.current = acks;
      offDataRef.current = onTerminalData(newTerminalId, (chunk) => {
        term.write(chunk, () => acks.add(chunk.length));
      });

      offExitRef.current = onTerminalExit(newTerminalId, (code) => {
        setIsClosed(true);
        setExitCode(code);
        unregisterTerminal(newTerminalId);
      });

      // Send user input, fanned out to the rest of the broadcast group when this terminal is a member
      term.onData((data) => {
        const id = terminalIdRef.current;
        if (!id) return;
        recorderRef.current?.add(data);
        for (const targetId of getBroadcastTargets(id)) {
          ipc.terminal.send({ terminalId: targetId, data });
        }
      });

      setIsInitializing(false);
    } catch (err) {
      if (termRef.current !== term) return;
      setOpenError(errorMessage(err));
      setIsInitializing(false);
      setIsClosed(true);
    }
  }, [session.sessionId]);

  /** Closes the backend shell and disposes the xterm instance and everything attached to it. */
  function teardown() {
    offDataRef.current?.();
    offDataRef.current = null;
    offExitRef.current?.();
    offExitRef.current = null;
    acksRef.current?.dispose();
    acksRef.current = null;
    if (terminalIdRef.current) {
      unregisterTerminal(terminalIdRef.current);
      void ipc.terminal.close({ terminalId: terminalIdRef.current }).catch(() => {});
      terminalIdRef.current = null;
      setTerminalId(null);
    }
    oscHandlerRef.current?.dispose();
    oscHandlerRef.current = null;
    highlighterRef.current?.dispose();
    highlighterRef.current = null;
    gpuRef.current?.dispose();
    gpuRef.current = null;
    // Disposing the terminal disposes its addons (fit, search, links) too.
    termRef.current?.dispose();
    termRef.current = null;
    setSearch(null);
  }

  // Open once per mounted pane, and again when a reconnect in place swaps the session under it:
  // the pane, its tab and its split stay where they are and get a shell on the new session.
  React.useEffect(() => {
    void initTerminal();
    return teardown;
  }, [initTerminal]);

  React.useEffect(() => {
    onLiveChange(paneId, isLive);
  }, [onLiveChange, paneId, isLive]);
  React.useEffect(() => () => onLiveChange(paneId, false), [onLiveChange, paneId]);

  // ResizeObserver -> fit + resize
  React.useEffect(() => {
    if (!containerRef.current) return;
    const observer = new ResizeObserver(() => {
      const fitAddon = fitAddonRef.current;
      const term = termRef.current;
      const terminalId = terminalIdRef.current;
      if (!fitAddon || !term || !terminalId) return;
      try {
        fitAddon.fit();
        const { cols, rows } = term;
        void ipc.terminal.resize({ terminalId, cols, rows }).catch(() => {});
      } catch {
        // fit() can throw when terminal is disposed
      }
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);

  // Apply Settings › Terminal changes to the open terminal, then refit (font size changes the grid).
  // Slices compare structurally, so an unrelated preference change doesn't re-run these effects.
  const terminalPrefs = usePreferences((p) => p.terminal);
  React.useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    Object.assign(term.options, xtermOptions(terminalPrefs));
    const terminalId = terminalIdRef.current;
    try {
      fitAddonRef.current?.fit();
      if (terminalId) void ipc.terminal.resize({ terminalId, cols: term.cols, rows: term.rows }).catch(() => {});
    } catch {
      // fit() can throw while hidden or disposed; the next resize catches up.
    }
  }, [terminalPrefs]);

  // Settings › Highlighting: recompile and re-colour what's already on screen.
  const highlightPrefs = usePreferences((p) => p.highlight);
  React.useEffect(() => {
    highlightRef.current = { enabled: highlightPrefs.enabled, rules: compileRules(highlightPrefs.rules) };
    highlighterRef.current?.refresh();
  }, [highlightPrefs]);

  // Shown: re-fit, take a WebGL context and catch up on highlighting. Hidden: give the context back
  // (Chromium caps them per page) and stop scanning.
  React.useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    highlighterRef.current?.setVisible(isVisible);
    if (!isVisible) {
      gpuRef.current?.dispose();
      gpuRef.current = null;
      return;
    }
    if (!gpuRef.current) gpuRef.current = attachGpuRenderer(term);
    try {
      fitAddonRef.current?.fit();
      const id = terminalIdRef.current;
      if (id) void ipc.terminal.resize({ terminalId: id, cols: term.cols, rows: term.rows }).catch(() => {});
    } catch {
      // fit() can throw while disposed
    }
  }, [isVisible]);

  // Edit › Find… (⌘F): files and terminals can be on screen together, so the pane registry picks one of them.
  const openFind = useStableCallback(() => {
    if (!termRef.current) return;
    setFindSignal((n) => n + 1);
  });
  React.useEffect(() => {
    const registration = registerPane(`terminal:${paneId}`, {
      preferred: false,
      supports: ["find"],
      root: () => rootRef.current,
      onAction: openFind,
    });
    registrationRef.current = registration;
    return () => registration.unregister();
  }, [paneId, openFind]);

  function closeFind() {
    setFindSignal(0);
    termRef.current?.focus();
  }

  /**
   * The actions on a collapsed terminal's bar still work, but nothing starts out of sight: the terminal comes back
   * first. Synchronously, so it can take the focus straight after.
   */
  function expandFirst() {
    if (onExpand) flushSync(onExpand);
  }

  /** After a dialog this pane opened. Does nothing if its tab was switched away meanwhile: hidden elements take no focus. */
  function focusTerminal() {
    termRef.current?.focus();
  }

  function toggleRecording() {
    if (!recorderRef.current) {
      expandFirst();
      recorderRef.current = new MacroRecorder();
      setIsRecording(true);
      termRef.current?.focus();
      return;
    }
    const steps = recorderRef.current.steps;
    recorderRef.current = null;
    setIsRecording(false);
    if (steps.length === 0) {
      toast("Nothing was typed, so there's no macro to save.");
      return;
    }
    setMacroName("");
    setUnsavedMacro(steps);
  }

  async function saveMacro() {
    if (!unsavedMacro || !macroName.trim()) return;
    try {
      await ipc.snippet.create({
        input: {
          name: macroName.trim(),
          command: describeMacro(unsavedMacro) || "Macro",
          tags: [],
          macro: unsavedMacro,
        },
      });
      toast.success(`Saved macro "${macroName.trim()}". Run it from the snippets list.`);
      setUnsavedMacro(null);
    } catch (err) {
      toast.error(`Couldn't save the macro: ${errorMessage(err)}`);
    }
  }

  /** Runs a snippet or macro as if typed here: into every terminal in the broadcast group when this one is in it. */
  function runSnippet(snippet: CommandSnippet) {
    const id = terminalIdRef.current;
    if (!id) return;
    const send = (data: string) => {
      for (const targetId of getBroadcastTargets(id)) ipc.terminal.send({ terminalId: targetId, data });
    };
    if (!snippet.macro) {
      send(`${snippet.command}\n`);
      return;
    }
    playbackRef.current?.abort();
    const controller = new AbortController();
    playbackRef.current = controller;
    setPlayingMacro(snippet.name);
    void playMacro(snippet.macro, send, controller.signal).finally(() => {
      if (playbackRef.current === controller) {
        playbackRef.current = null;
        setPlayingMacro(null);
      }
    });
  }

  // Stop a playing macro if the pane goes away.
  React.useEffect(() => () => playbackRef.current?.abort(), []);

  function handleToggleBroadcast() {
    if (!terminalId) return;
    if (isBroadcastMember) {
      leaveBroadcastGroup(terminalId);
      return;
    }
    expandFirst();
    if (shouldWarnBeforeBroadcast() && getPreferences().sessions.warnBeforeMultiExec) {
      setConfirmBroadcast(true);
      return;
    }
    joinBroadcastGroup(terminalId);
  }

  /** Reset: a fresh shell in this pane. Asks first while one is running (Settings › Sessions). */
  async function requestReset() {
    expandFirst();
    if (isLive && !(await confirmLiveClose(RESET_TERMINAL_PROMPT))) return;
    void initTerminal();
  }

  function runMenuCommand(command: TerminalMenuCommand | null) {
    const term = termRef.current;
    if (!command || !term) return;
    switch (command) {
      case "copy":
        void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        break;
      case "paste":
        void pasteInto(term);
        break;
      case "selectAll":
        term.selectAll();
        break;
      case "clearScrollback":
        term.clear();
        break;
      case "find":
        openFind();
        return;
      case "splitRight":
        onSplit("horizontal");
        return;
      case "splitDown":
        onSplit("vertical");
        return;
      case "toggleBroadcast":
        handleToggleBroadcast();
        break;
      case "toggleRecording":
        toggleRecording();
        break;
      case "snippets":
        expandFirst();
        setShowSnippets(true);
        return;
      case "reset":
        void requestReset();
        return;
      case "close":
        onClose();
        return;
    }
    term.focus();
  }

  async function openContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    const term = termRef.current;
    if (!term) return;
    const menu = buildTerminalMenu({
      hasSelection: term.hasSelection(),
      isLive,
      canSplitRight,
      canSplitDown,
      broadcasting: isBroadcastMember,
      recording: isRecording,
      closeLabel,
    });
    const { commandId } = await window.nexusAPI.Menu.popup({ items: menu.items });
    runMenuCommand(commandFor(menu, commandId));
  }

  /** Status and actions for this pane, shown in the terminal tab bar while this pane has focus. */
  const actions = (
    <>
      {isRecording && (
        <Text variant="small" className="text-support-red font-medium" role="status">
          Recording macro
        </Text>
      )}
      {playingMacro && (
        <>
          <Text variant="small" color="secondary" role="status">
            Playing {playingMacro}
          </Text>
          <Button variant="transparent" size="small" onClick={() => playbackRef.current?.abort()}>
            Stop
          </Button>
        </>
      )}
      {isBroadcastMember && !showHeader && (
        <Text variant="small" className="text-support-yellow font-medium" role="status">
          Broadcast · {broadcastGroup.size}
        </Text>
      )}
      {isLive && (
        <Button
          variant="transparent"
          size="small"
          iconOnly
          className={cn("size-6", isBroadcastMember && "bg-support-yellow/20 hover:bg-support-yellow/30")}
          onClick={handleToggleBroadcast}
          aria-label={isBroadcastMember ? "Stop broadcasting input" : "Broadcast input"}
          aria-pressed={isBroadcastMember}
          title={
            isBroadcastMember
              ? "Stop broadcasting input"
              : "Broadcast input: typing here also goes to every terminal in the group"
          }
        >
          <RadioTowerIcon className={cn("size-3.5", isBroadcastMember ? "text-support-yellow" : "text-tertiary")} />
        </Button>
      )}
      {isLive && (
        <Button
          variant="transparent"
          size="small"
          iconOnly
          className="size-6"
          onClick={toggleRecording}
          aria-label={isRecording ? "Stop recording macro" : "Record a macro"}
          aria-pressed={isRecording}
          title={isRecording ? "Stop recording" : "Record a macro: everything you type until you stop"}
        >
          {isRecording ? (
            <SquareIcon className="size-3.5 fill-support-red text-support-red" />
          ) : (
            <CircleIcon className="size-3.5 text-tertiary" />
          )}
        </Button>
      )}
      {isLive && (
        <Button
          variant="transparent"
          size="small"
          iconOnly
          className="size-6"
          onClick={() => {
            expandFirst();
            setShowSnippets(true);
          }}
          aria-label="Run a snippet or macro"
          title="Run a snippet or macro"
        >
          <ListIcon className="size-3.5 text-tertiary" />
        </Button>
      )}
      {isLive && (
        <Button
          variant="transparent"
          size="small"
          iconOnly
          className="size-6"
          onClick={() => void requestReset()}
          aria-label="Reset terminal"
          title="Reset terminal"
        >
          <RefreshCwIcon className="size-3.5 text-tertiary" />
        </Button>
      )}
    </>
  );

  return (
    <div
      ref={rootRef}
      onFocus={() => registrationRef.current?.noteFocus()}
      className={cn(
        "terminal-surface h-full flex flex-col",
        isBroadcastMember && "ring-2 ring-inset ring-support-yellow/70",
      )}
    >
      {toolbarSlot && createPortal(actions, toolbarSlot)}

      {showHeader && (
        <div className="flex items-center gap-1.5 h-6 pl-2.5 pr-1 border-b border-separator shrink-0">
          <Text variant="small" color="tertiary" className="flex-1 truncate text-[11px]">
            {session.username ? `${session.username}@` : ""}
            {session.host || session.name}
          </Text>
          {isBroadcastMember && (
            <Text variant="small" className="text-support-yellow font-medium text-[11px]" role="status">
              Broadcast · {broadcastGroup.size}
            </Text>
          )}
          {closeLabel && (
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              title={closeLabel}
              className="flex size-5 items-center justify-center rounded text-tertiary hover:bg-control-subtle hover:text-primary"
            >
              <XIcon className="size-3" />
            </button>
          )}
        </div>
      )}

      <div className="flex-1 relative min-h-0 [container:pane/size]" onContextMenu={(e) => void openContextMenu(e)}>
        {/* isolate: xterm's layers have z-indexes that would otherwise take the clicks meant for the messages below. */}
        <div ref={containerRef} className="absolute inset-0 isolate p-2" />

        {findSignal > 0 && search && <TerminalFindBar search={search} focusSignal={findSignal} onClose={closeFind} />}

        {isInitializing && (
          <div className="absolute inset-0 flex items-center justify-center bg-[var(--bg)]">
            <Text variant="small" color="tertiary">
              Connecting…
            </Text>
          </div>
        )}

        {isClosed && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center bg-[var(--bg)]/90 short-pane:flex-row short-pane:gap-2 short-pane:px-2">
            {openError ? (
              <>
                <Text color="secondary" className="short-pane:shrink-0 short-pane:text-xs">
                  Couldn't open a terminal
                </Text>
                <Text
                  variant="small"
                  color="tertiary"
                  className="max-w-md select-text break-words short-pane:min-w-0 short-pane:truncate"
                  title={openError}
                >
                  {openError}
                </Text>
              </>
            ) : (
              <Text color="secondary" className="short-pane:min-w-0 short-pane:truncate short-pane:text-xs">
                Terminal closed{exitCode !== null ? ` (exit ${exitCode})` : ""}
              </Text>
            )}
            <div className="flex shrink-0 gap-2">
              <Button variant="filled" size="small" className="short-pane:h-6" onClick={() => void initTerminal()}>
                {openError ? "Retry" : "Reopen"}
              </Button>
              {closeLabel && (
                // The pane's header has a close button too, so a short pane drops this one.
                <Button
                  variant="transparent"
                  size="small"
                  className={cn("short-pane:h-6", showHeader && "short-pane:hidden")}
                  onClick={onClose}
                >
                  {closeLabel}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      <SnippetLibraryDialog
        open={showSnippets}
        onOpenChange={setShowSnippets}
        onRun={runSnippet}
        onCloseFocus={focusTerminal}
      />

      <Dialog
        open={unsavedMacro !== null}
        onOpenChange={(open) => !open && setUnsavedMacro(null)}
        title="Save macro"
        size="small"
        onCloseFocus={focusTerminal}
      >
        <form
          className="flex flex-col gap-2 px-4 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            void saveMacro();
          }}
        >
          <Field label="Name">
            <Input
              autoFocus
              placeholder="Restart web stack"
              value={macroName}
              onChange={(e) => setMacroName(e.target.value)}
            />
          </Field>
          <Text variant="small" color="tertiary" className="font-mono break-all">
            {unsavedMacro ? describeMacro(unsavedMacro) : ""}
          </Text>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="filled" type="button" onClick={() => setUnsavedMacro(null)}>
              Discard
            </Button>
            <Button variant="accent" type="submit" disabled={!macroName.trim()}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>

      <AlertDialog
        open={confirmBroadcast}
        onOpenChange={setConfirmBroadcast}
        title="Broadcast input from this terminal?"
        description="Everything you type here will be sent to every other terminal in the broadcast group too, including tabs on different servers. Double-check which servers are in the group before running anything destructive."
        confirmLabel="Broadcast"
        confirmVariant="destructive"
        onConfirm={() => {
          acknowledgeBroadcastWarning();
          if (terminalId) joinBroadcastGroup(terminalId);
        }}
      />
    </div>
  );
}
