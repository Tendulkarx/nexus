/**
 * Nexus Preload Script
 *
 * Runs before renderer code and sets up the secure bridge between the
 * renderer and the main process via `contextBridge`/`ipcRenderer`.
 *
 * SECURITY MODEL:
 * - This is the ONLY file that should import from "electron" on the renderer side.
 * - Renderer code should ONLY access window.nexusAPI.
 * - We never expose ipcRenderer directly — only specific, controlled channels.
 * - nexusAPI.ipc only reaches channels listed in IPC (shared/ipc-contract.ts);
 *   anything else is refused here, before it gets to main.
 * - Listeners never see the real IpcRendererEvent (its `sender` is ipcRenderer
 *   itself, which would hand the page every channel).
 */
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  IpcRendererEvent,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import type { NativeThemeInfo } from "./lib/native-theme";
import { IPC } from "./shared/ipc-contract";

interface PopupMenuItem {
  label?: string;
  commandId?: number;
  type?: "separator";
}
interface PopupMenuOptions {
  items: PopupMenuItem[];
}
interface PopupMenuResult {
  commandId: number | null;
}

/** What a listener gets in place of the IpcRendererEvent. */
export interface NexusIpcEvent {
  readonly channel: string;
}
type IpcListener = (event: NexusIpcEvent, ...args: unknown[]) => void;

function channelNames(node: unknown, into: Set<string>): Set<string> {
  if (typeof node === "string") into.add(node);
  else if (typeof node === "object" && node !== null) for (const value of Object.values(node)) channelNames(value, into);
  return into;
}

/** Every channel in the IPC contract. The native-bridge channels below are called directly, not through ipc.*. */
const ALLOWED_CHANNELS: ReadonlySet<string> = channelNames(IPC, new Set());

function assertAllowed(channel: string): void {
  if (typeof channel !== "string" || !ALLOWED_CHANNELS.has(channel)) {
    throw new Error(`nexusAPI.ipc: channel "${String(channel)}" is not allowed`);
  }
}

/** Wraps a listener so it gets a plain event object rather than the IpcRendererEvent. */
function wrap(channel: string, callback: IpcListener): (event: IpcRendererEvent, ...args: unknown[]) => void {
  return (_event, ...args) => callback({ channel }, ...args);
}

const nexusAPI = {
  dialog: {
    showOpenDialog: (options?: OpenDialogOptions): Promise<OpenDialogReturnValue> =>
      ipcRenderer.invoke("dialog:showOpenDialog", options),
    showSaveDialog: (options?: SaveDialogOptions): Promise<SaveDialogReturnValue> =>
      ipcRenderer.invoke("dialog:showSaveDialog", options),
  },

  webUtils: {
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  },

  nativeTheme: {
    getInfo: (): Promise<NativeThemeInfo> => ipcRenderer.invoke("nativeTheme:getInfo"),
    setThemeSource: (source: "system" | "light" | "dark"): Promise<boolean> =>
      ipcRenderer.invoke("nativeTheme:setThemeSource", source),
  },

  Menu: {
    popup: (options: PopupMenuOptions): Promise<PopupMenuResult> => ipcRenderer.invoke("Menu:popup", options),
  },

  ipc: {
    /** Invoke a backend handler and wait for the result. */
    invoke: <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
      try {
        assertAllowed(channel);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(channel, ...args);
    },

    /** Fire-and-forget message to a main-process listener registered with ipcMain.on(). */
    send: (channel: string, ...args: unknown[]): void => {
      assertAllowed(channel);
      ipcRenderer.send(channel, ...args);
    },

    on: (channel: string, callback: IpcListener): (() => void) => {
      assertAllowed(channel);
      const listener = wrap(channel, callback);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },

    once: (channel: string, callback: IpcListener): (() => void) => {
      assertAllowed(channel);
      const listener = wrap(channel, callback);
      ipcRenderer.once(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
  },
};

contextBridge.exposeInMainWorld("nexusAPI", nexusAPI);

export type NexusAPI = typeof nexusAPI;
