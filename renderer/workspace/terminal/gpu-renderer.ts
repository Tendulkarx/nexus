/**
 * xterm's WebGL renderer, with the DOM renderer as the fallback. Chromium caps
 * live WebGL contexts per page (about 16) and drops the oldest past that, so
 * terminal panes only hold one while visible: TerminalPane attaches it when
 * shown and disposes it when hidden. If the context can't be created, or is
 * lost later (GPU reset, the cap), xterm goes back to the DOM renderer.
 */
import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";

/** Set after a failed context creation so later panes don't keep retrying on a machine without WebGL. */
let unavailable = false;

export interface GpuRenderer {
  dispose(): void;
}

/** Loads the WebGL renderer into an opened terminal; null when it isn't available (the DOM renderer stays). */
export function attachGpuRenderer(term: Terminal): GpuRenderer | null {
  if (unavailable || !term.element) return null;
  let addon: WebglAddon | null = new WebglAddon();
  try {
    term.loadAddon(addon);
  } catch {
    unavailable = true;
    addon.dispose();
    return null;
  }
  const lost = addon.onContextLoss(() => dispose());
  function dispose() {
    lost.dispose();
    addon?.dispose(); // back to the DOM renderer
    addon = null;
  }
  return { dispose };
}
