// Main process entry point. Registers app-feature IPC handlers plus a small
// set of "native bridge" handlers (dialog, nativeTheme, context-menu popup)
// that Electron doesn't auto-wire but that the preload/renderer actually call.
import { pathToFileURL } from "url";

import { app, BrowserWindow, Menu, shell, dialog, nativeTheme, ipcMain, protocol, net, screen } from "electron";
import type {
  BaseWindow,
  MenuItemConstructorOptions,
  MessageBoxOptions,
  MessageBoxSyncOptions,
  WebContents,
} from "electron";

import { buildMenuTemplate } from "./app-menu.js";
import { registerHandlers } from "./handlers/index.js";
import { UNFINISHED_TRANSFERS_NOTE, confirmLoss, quitWarning, settleWithin, unsavedWarning } from "./quit-flow.js";
import { isExternalLinkAllowed } from "./windows/app-url.js";
import { getPreloadPath, getWindowUrl, isOwnAppUrl } from "./windows/window-paths.js";
import { openSettingsWindow } from "./windows/settings-window.js";
import { connectionSyncService } from "./services/connection-sync-service.js";
import { editManager, type UnsyncedReview } from "./services/edit-manager.js";
import { reportKeptOnQuit } from "./services/edit-prompts.js";
import { cleanupDragDownloads, prepareDragDownload } from "./services/drag-download.js";
import { flushAllDataStores } from "./services/data-store.js";
import { emitToRenderer } from "./services/ipc-emitter.js";
import { portForwardManager } from "./services/port-forward-manager.js";
import { sessionManager } from "./services/session-manager.js";
import { terminalService } from "./services/terminal-service.js";
import { scanService } from "./services/tools/scan-service.js";
import { homebrewService } from "./services/tools/homebrew.js";
import { remoteLogService } from "./services/tools/remote-log.js";
import { serverManager } from "./services/servers/server-manager.js";
import { appSettingsStore } from "./services/app-settings-store.js";
import { authPrompts } from "./services/auth-prompts.js";
import { transferManager } from "./services/transfer-manager.js";
import { transferScheduler } from "./services/transfer-scheduler.js";
import { unsavedDocuments, type DocumentsReview } from "./services/unsaved-documents.js";
import { createWindowStateStorage, fitToWorkArea, trackWindowState, type Rect } from "./services/window-state.js";
import { logger } from "./logger.js";
import { IPC } from "../renderer/shared/ipc-contract.js";
import { MENU_ACTIONS } from "../renderer/shared/menu-actions.js";
import type { Shortcuts } from "../renderer/shared/shortcuts.js";

// ── Crash safety ──────────────────────────────────────────────────────
// A stray throw in a socket callback or a forgotten .catch() must not take
// every open session down with it. Log it and keep running.
process.on("uncaughtException", (error) => {
  logger.error("main", "Uncaught exception", error);
});
process.on("unhandledRejection", (reason) => {
  logger.error("main", "Unhandled promise rejection", reason);
});

// ── State ─────────────────────────────────────────────────────────────
let mainWindow: BrowserWindow | null = null;
let mainWindowCreation: Promise<BrowserWindow> | null = null;
let stopDockUpdates: (() => void) | null = null;

let lastDockBadge = "";
let lastDockProgress = -1;

const windowStateStorage = createWindowStateStorage();
const MAIN_WINDOW_MIN_SIZE = { width: 900, height: 520 };

/** How long quitting waits for sessions, servers and forwards to close before giving up on them. */
const QUIT_CLEANUP_TIMEOUT_MS = 3000;
type QuitState = "running" | "confirming" | "cleaning" | "done";
let quitState: QuitState = "running";

function start(): void {
  // Privileged scheme for dragging a remote file out to Finder (renderer sets a
  // "DownloadURL" drag-data entry pointing at nexus-drag://<sessionId>/<path>;
  // Chromium fetches it only once the OS drop target actually accepts the
  // file). Must be registered before the app is ready.
  protocol.registerSchemesAsPrivileged([
    { scheme: "nexus-drag", privileges: { standard: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
  ]);

  registerHandlers();
  registerNativeBridgeHandlers();
  registerNavigationGuards();
  registerLifecycleHandlers();

  app.whenReady().then(async () => {
    // Before any window opens, or menus and the first frame use the macOS appearance instead.
    nativeTheme.themeSource = await appSettingsStore.getThemeSource();
    setupApplicationMenu((await appSettingsStore.getPreferences()).shortcuts);
    appSettingsStore.onPreferencesChanged((prefs) => setupApplicationMenu(prefs.shortcuts));
    registerDragDownloadProtocol();
    void transferManager.restore();
    void transferScheduler.init().catch((error) => logger.error("main", "Couldn't restore scheduled transfers", error));
    try {
      await createMainWindow();
    } catch (error) {
      logger.error("main", "Failed to create main window", error);
    }
    void checkForUpdates();
    stopDockUpdates = transferManager.onChange(updateDockTransferProgress);
    void connectionSyncService.init();
  });
}

// ── Window creation ───────────────────────────────────────────────────
/** The main window, or null once it has been closed. */
function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

/** Creates the main window, or returns the existing one (also while it's still being created). */
function createMainWindow(): Promise<BrowserWindow> {
  const existing = getMainWindow();
  if (existing) return Promise.resolve(existing);
  if (!mainWindowCreation) {
    mainWindowCreation = buildMainWindow().finally(() => {
      mainWindowCreation = null;
    });
  }
  return mainWindowCreation;
}

/** Last session's bounds and maximised/full-screen state, with the bounds dropped if they'd be off every display. */
async function restoredMainWindowState(): Promise<{ bounds: Rect | null; maximized: boolean; fullScreen: boolean }> {
  try {
    const saved = await windowStateStorage.load();
    if (!saved) return { bounds: null, maximized: false, fullScreen: false };
    const display = screen.getDisplayMatching(saved.bounds);
    const bounds = fitToWorkArea(saved.bounds, display.workArea, MAIN_WINDOW_MIN_SIZE);
    if (!bounds) logger.info("main", "Saved window position is off-screen; opening centred");
    return { bounds, maximized: saved.maximized, fullScreen: saved.fullScreen };
  } catch (error) {
    logger.warn("main", "Couldn't restore the window's size and position", error);
    return { bounds: null, maximized: false, fullScreen: false };
  }
}

async function buildMainWindow(): Promise<BrowserWindow> {
  const restored = await restoredMainWindowState();
  // 720px used to be the floor, but the Quick Connect bar's fixed-width
  // fields (protocol/port/username/password/Connect) don't fit next to the
  // sidebar below that — the Connect button would get clipped with no
  // scrollbar to reach it. 900px is the smallest width that keeps everything
  // visible at the sidebar's minimum width.
  const win = new BrowserWindow({
    // Without saved (and visible) bounds, Electron centres the default size.
    ...(restored.bounds ?? { width: 1200, height: 800 }),
    minWidth: MAIN_WINDOW_MIN_SIZE.width,
    minHeight: MAIN_WINDOW_MIN_SIZE.height,
    title: app.name || "Nexus",
    show: false, // Don't show until ready-to-show (prevents flickering)
    // The renderer CSS (main-window.html's translucent --background, the
    // `.drag-region`/`data-toolbar` traffic-light-aware layout) expects a
    // hidden-title-bar, vibrancy-backed window rather than Electron's plain
    // default titled window.
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 14 },
    vibrancy: "sidebar",
    visualEffectState: "active",
    backgroundColor: "#00000000",
    transparent: true,
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // preload only uses contextBridge/ipcRenderer/webUtils — no Node built-ins needed
    },
  });
  mainWindow = win;
  lastDockProgress = -1; // a new window has no progress bar yet

  win.once("ready-to-show", () => {
    if (win.isDestroyed()) return;
    if (restored.fullScreen) win.setFullScreen(true);
    else if (restored.maximized) win.maximize();
    win.show();
  });
  trackWindowState(win, windowStateStorage);
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  const url = await getWindowUrl("main-window.html");
  logger.info("main", "Resolved main window URL", { url });
  await win.loadURL(url);
  return win;
}

/** Brings the main window forward, recreating it if it was closed (Dock click, second launch). */
async function showMainWindow(): Promise<BrowserWindow> {
  const win = await createMainWindow();
  if (!win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  return win;
}

// ── Application menu ──────────────────────────────────────────────────
/** The BrowserWindow behind a menu click's window argument, if it's still open. */
function asBrowserWindow(win: BaseWindow | undefined): BrowserWindow | null {
  return win instanceof BrowserWindow && !win.isDestroyed() ? win : null;
}

/** Sends a menu action to the main window, opening it first if it was closed. */
function sendToMainWindow(action: string): void {
  const existing = getMainWindow();
  if (existing) {
    existing.webContents.send(IPC.menu.action, action);
    return;
  }
  // A recreated window only listens once its renderer has mounted; if this
  // arrives before that, the action just ends up opening the window.
  void showMainWindow()
    .then((win) => {
      if (!win.isDestroyed()) win.webContents.send(IPC.menu.action, action);
    })
    .catch((error) => logger.error("main", "Failed to reopen the main window", error));
}

/** Builds the menu with the user's shortcuts (Settings › Keyboard Shortcuts); "" leaves an item without one. */
function setupApplicationMenu(shortcuts: Shortcuts): void {
  const template = buildMenuTemplate(
    shortcuts,
    { isPackaged: app.isPackaged },
    {
      openSettings: () => void openSettingsWindow(),
      sendToMain: sendToMainWindow,
      sendToWindow: (action, win) => {
        const target = asBrowserWindow(win);
        if (target) target.webContents.send(IPC.menu.action, action);
        else sendToMainWindow(action);
      },
      closeTab: (win) => {
        const target = asBrowserWindow(win);
        if (!target) return;
        // ⌘W closes a tab in the main window, and closes any other window
        // outright (Settings, a popped-out session) — those have no tabs.
        if (target === getMainWindow()) target.webContents.send(IPC.menu.action, MENU_ACTIONS.closeTab);
        else target.close();
      },
      closeWindow: (win) => asBrowserWindow(win)?.close(),
      openExternal: (url) => void shell.openExternal(url),
    },
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  logger.info("main", "Application menu configured");
}

// ── Navigation guards ─────────────────────────────────────────────────
// Every window has the preload bridge, so none may ever show anything but
// the app's own pages: no popups (links go to the browser instead), no
// navigating away (a dropped .html file or link would otherwise load with
// full nexusAPI access), and no <webview>.
function registerNavigationGuards(): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalLinkAllowed(url)) void shell.openExternal(url);
      else logger.warn("main", "Blocked window.open", { url });
      return { action: "deny" };
    });
    const guard = (event: { preventDefault(): void; url: string }) => {
      if (isOwnAppUrl(event.url)) return;
      event.preventDefault();
      logger.warn("main", "Blocked navigation away from the app", { url: event.url });
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    // The renderer's beforeunload guard (lib/editor-documents.ts) stops a window closing or
    // reloading with unsaved documents; Electron shows nothing by itself, so ask here.
    contents.on("will-prevent-unload", (event) => {
      // Agreed to already, by quitting. Not so for a window that never confirmed it had stopped taking changes.
      const agreed = unsavedDocuments.mayDiscard(contents);
      if (agreed || confirmDiscardUnsaved(contents)) event.preventDefault(); // let it unload
      else if (quitState === "done") resumeAfterQuit(); // the quit stops here
    });
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
      logger.warn("main", "Blocked <webview>");
    });
  });
}

function confirmDiscardUnsaved(contents: WebContents): boolean {
  const options: MessageBoxSyncOptions = {
    type: "warning",
    message: "Discard unsaved changes?",
    detail: "Files open in this window have changes that aren't saved to the server.",
    buttons: ["Cancel", "Discard Changes"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const win = BrowserWindow.fromWebContents(contents);
  return (win ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options)) === 1;
}

// ── Native bridge handlers ──────────────────────────────────────────────
// Electron has no built-in "safe defaults" bridge for dialog/nativeTheme/Menu,
// so we wire exactly what renderer/preload.ts exposes — nothing else. (The
// renderer used to be able to replace the whole application menu, show
// arbitrary message boxes and beep; it can now only pop up context menus.)
interface PopupMenuResult {
  commandId: number | null;
}

function registerNativeBridgeHandlers(): void {
  ipcMain.handle("dialog:showOpenDialog", (_e, options) => dialog.showOpenDialog(options ?? {}));
  ipcMain.handle("dialog:showSaveDialog", (_e, options) => dialog.showSaveDialog(options ?? {}));

  ipcMain.handle("nativeTheme:getInfo", () => ({
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    themeSource: nativeTheme.themeSource,
  }));
  ipcMain.handle("nativeTheme:setThemeSource", async (_e, source: unknown) => {
    if (source !== "system" && source !== "light" && source !== "dark") {
      throw new Error("nativeTheme:setThemeSource: invalid source");
    }
    nativeTheme.themeSource = source;
    await appSettingsStore.setThemeSource(source);
    return true;
  });

  // Real Electron's Menu.popup() supports click callbacks directly, but the
  // renderer (file-pane.tsx) still speaks the commandId-dispatch shape it was
  // built against — this handler bridges the two rather than requiring a
  // renderer-side rewrite. Only labels, separators and command ids get
  // through: no roles, accelerators or submenus from the renderer.
  ipcMain.handle("Menu:popup", (event, options: unknown): Promise<PopupMenuResult> => {
    const rawItems = typeof options === "object" && options !== null ? (options as { items?: unknown }).items : null;
    const items = Array.isArray(rawItems) ? (rawItems as unknown[]) : [];
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: PopupMenuResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const template: MenuItemConstructorOptions[] = items.map((raw) => {
        const item = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        if (item.type === "separator") return { type: "separator" };
        const commandId = typeof item.commandId === "number" ? item.commandId : null;
        return {
          label: typeof item.label === "string" ? item.label : "",
          click: () => settle({ commandId }),
        };
      });
      const menu = Menu.buildFromTemplate(template);
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      menu.popup({ window: win, callback: () => settle({ commandId: null }) });
    });
  });
}

// ── Dock transfer progress (macOS only — app.dock is undefined elsewhere) ──
/** Driven by transferManager.onChange; only touches the Dock and the window when something changed. */
function updateDockTransferProgress(): void {
  const { count, progress } = transferManager.getActiveSummary();
  const badge = count > 0 ? String(count) : "";
  if (badge !== lastDockBadge) {
    app.dock?.setBadge(badge);
    lastDockBadge = badge;
  }
  // Whole-percent steps are as fine as the Dock can show anyway.
  const bar = count > 0 ? Math.round(progress * 100) / 100 : -1;
  const win = getMainWindow();
  if (win && bar !== lastDockProgress) {
    win.setProgressBar(bar);
    lastDockProgress = bar;
  }
}

// ── Lifecycle events ──────────────────────────────────────────────────
function registerLifecycleHandlers(): void {
  app.on("window-all-closed", () => {
    // On macOS, apps typically don't quit when all windows are closed.
  });

  // Dock icon click: bring back the main window even if another window
  // (Settings, a popped-out session) is still open.
  app.on("activate", () => {
    if (!app.isReady()) return;
    void showMainWindow().catch((error) => logger.error("main", "Failed to show the main window", error));
  });

  // Quitting is held once: confirm if anything would be lost, close
  // everything (bounded by a timeout), then quit for real.
  app.on("before-quit", (event) => {
    if (quitState === "done") return;
    event.preventDefault();
    if (quitState === "running") void quitGracefully();
  });

  // Every window is closed and nothing can stop the quit any more, so the external editors' local copies can go.
  // One that was saved after the user answered is kept, and Nexus stays long enough to say where.
  app.on("will-quit", (event) => {
    const kept = editManager.finishQuit();
    if (kept.length === 0) return;
    event.preventDefault();
    reportKeptOnQuit(kept)
      .catch((error) => logger.error("main", "Couldn't report kept edits", error))
      .finally(() => app.quit());
  });
}

function resumeAfterQuit(): void {
  quitState = "running";
  unsavedDocuments.release();
  editManager.cancelQuit();
}

async function quitGracefully(): Promise<void> {
  quitState = "confirming";
  let confirmed = true;
  try {
    confirmed = await confirmQuit();
  } catch (error) {
    logger.error("main", "Quit confirmation failed; quitting anyway", error);
    editManager.beginQuit(null); // nobody was asked, so copies with changes stay
  }
  if (!confirmed) {
    resumeAfterQuit();
    return;
  }
  quitState = "cleaning";
  logger.info("main", "Quitting, closing connections...");
  const result = await settleWithin(cleanUpForQuit(), QUIT_CLEANUP_TIMEOUT_MS);
  if (result === "timeout") logger.warn("main", "Cleanup didn't finish in time; quitting anyway");
  quitState = "done";
  app.quit();
}

interface UnsavedWork {
  documents: DocumentsReview;
  edits: UnsyncedReview;
}

/**
 * Asks what quitting may lose. The in-app editors take no changes from before the question until the quit is over or
 * called off. External editors can't be held, so a copy saved while the question is open is asked about again, and
 * one saved after it is kept (finishQuit).
 */
function confirmQuit(): Promise<boolean> {
  return confirmLoss<UnsavedWork>({
    look: async () => {
      const documents = await unsavedDocuments.hold();
      return { documents, edits: editManager.reviewUnsynced() };
    },
    ask: askToQuit,
    commit: ({ documents, edits }) => {
      if (!unsavedDocuments.unchangedSince(documents) || !editManager.beginQuit(edits)) return false;
      unsavedDocuments.agree(documents);
      return true;
    },
  });
}

/**
 * Asks before quitting with live sessions or running transfers (Settings › Sessions can turn this
 * off), and always when files have unsaved changes.
 */
async function askToQuit({ documents, edits }: UnsavedWork, again: boolean): Promise<boolean> {
  const prefs = await appSettingsStore.getPreferences();
  const unsaved = unsavedWarning(documents.documents + edits.size);
  const transfers = transferManager.getActiveSummary().count;
  const live = prefs.sessions.confirmBeforeQuit
    ? quitWarning(sessionManager.list().length, transfers)
    : null;
  if (!unsaved && !live) return true;

  const options: MessageBoxOptions = {
    type: "warning",
    message: "Quit Nexus?",
    detail: [again && "A file changed while Nexus was asking.", unsaved && `${unsaved} Quitting discards them.`, live && `${live} Quitting closes them.${transfers > 0 ? ` ${UNFINISHED_TRANSFERS_NOTE}` : ""}`]
      .filter(Boolean)
      .join("\n\n"),
    buttons: ["Cancel", unsaved ? "Discard and Quit" : "Quit"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    // Unsaved changes are always asked about, so there's nothing to turn off then.
    ...(unsaved ? {} : { checkboxLabel: "Don't ask again", checkboxChecked: false }),
  };
  const { response, checkboxChecked } = await dialog.showMessageBox(options);
  if (response !== 1) return false;
  if (checkboxChecked) {
    const next = await appSettingsStore.updatePreferences({ sessions: { confirmBeforeQuit: false } });
    emitToRenderer(IPC.preferences.changed, next);
  }
  return true;
}

async function cleanUpForQuit(): Promise<void> {
  stopDockUpdates?.();
  authPrompts.cancelAll();
  transferScheduler.stop();
  transferManager.pauseAll();
  // Now, in case closing connections runs into the timeout; again below for any that finished meanwhile.
  const savedTransfers = transferManager.flush().catch((error) => logger.error("main", "Couldn't save transfers", error));
  cleanupDragDownloads();
  terminalService.closeAll();
  scanService.cancelAll();
  homebrewService.cancelAll();
  remoteLogService.cancelAll();
  await Promise.allSettled([
    serverManager.stopAll(),
    // Forwards first: remote ones need the SSH connection to cancel cleanly.
    portForwardManager.closeAll().finally(() => sessionManager.closeAll()),
  ]);
  await savedTransfers;
  await transferManager.flush().catch((error) => logger.error("main", "Couldn't save transfers", error));
  // Batched stores (activity log, recent folders) hold up to 250 ms of writes. A synchronous
  // will-quit hook in data-store.ts is the backstop if this is cut short by the timeout.
  await flushAllDataStores();
}

// ── Auto-update ───────────────────────────────────────────────────────
// Harmless no-op in dev / unpackaged builds — checkForUpdatesAndNotify()
// itself no-ops when app.isPackaged is false, but we still guard broadly so
// a network hiccup or missing publish config never blocks startup. Loaded
// only here, so startup doesn't pay for electron-updater.
async function checkForUpdates(): Promise<void> {
  if (!app.isPackaged) {
    logger.debug("update", "Skipping update check — running unpackaged (dev build)");
    return;
  }
  try {
    // electron-updater ships as CommonJS with no real named exports — under
    // Node ESM ("type": "module" in package.json) it must be imported via its
    // default export and destructured, not `import { autoUpdater } from ...`.
    const { default: electronUpdaterPkg } = await import("electron-updater");
    const { autoUpdater } = electronUpdaterPkg;
    await autoUpdater.checkForUpdatesAndNotify();
  } catch (error) {
    logger.warn("update", "Update check failed (non-fatal)", error);
  }
}

function registerDragDownloadProtocol(): void {
  protocol.handle("nexus-drag", async (request) => {
    try {
      const url = new URL(request.url);
      const sessionId = url.hostname;
      const remotePath = decodeURIComponent(url.pathname.slice(1));
      const tempPath = await prepareDragDownload(sessionId, remotePath);
      return net.fetch(pathToFileURL(tempPath).toString());
    } catch (error) {
      logger.error("main", "Drag-out download failed", error);
      return new Response("Download failed", { status: 500 });
    }
  });
}

// ── Single instance ───────────────────────────────────────────────────
// A second copy would fight over the same userData files (connections,
// known hosts, settings), so it hands over to the running one and exits.
// Last in the file so every declaration above is initialised first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!app.isReady()) return;
    void showMainWindow().catch((error) => logger.error("main", "Failed to show the main window", error));
  });
  start();
}
