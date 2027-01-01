import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite";

import { injectContentSecurityPolicy } from "./main/windows/csp";

/**
 * Adds the Content-Security-Policy <meta> to every renderer page: strict in
 * builds, relaxed in `electron-vite dev` for the dev server, HMR and
 * react-refresh's inline preamble. See main/windows/csp.ts.
 */
function rendererCsp(): Plugin {
  let mode: "development" | "production" = "production";
  return {
    name: "nexus-renderer-csp",
    configResolved(config) {
      mode = config.command === "serve" ? "development" : "production";
    },
    transformIndexHtml: {
      // After Vite's own transforms, so the hashes cover the final inline scripts.
      order: "post",
      handler: (html) => injectContentSecurityPolicy(html, mode),
    },
  };
}

// `ssh2` (used by ssh2-sftp-client and the interactive terminal) can't be bundled
// into the main process: its agent.js relies on `__dirname` and it ships an
// optional native binding (cpu-features). `externalizeDepsPlugin()` externalizes
// every runtime dependency (ssh2 included) so it's `require()`d from
// node_modules at runtime instead of bundled — same constraint, expressed the
// electron-vite way.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "main/index.ts"),
        },
      },
    },
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "renderer/shared"),
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "renderer/preload.ts"),
        },
        output: {
          // Sandboxed preload scripts (webPreferences.sandbox: true) load
          // through Electron's CJS-only sandbox bundle loader, which can't
          // execute ESM `import` syntax — even from a `.mjs` file. Force
          // CommonJS output here despite `"type": "module"` in package.json;
          // `.cjs` is always treated as CommonJS by Node regardless of that
          // field.
          format: "cjs",
          entryFileNames: "index.cjs",
        },
      },
    },
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "renderer/shared"),
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "renderer"),
    build: {
      outDir: resolve(__dirname, "out/renderer"),
      // electron-vite turns minification off by default; the renderer bundles are large enough
      // (CodeMirror, xterm, noVNC, Radix) that parse time at startup is worth the saving.
      minify: true,
      rollupOptions: {
        input: {
          "main-window": resolve(__dirname, "renderer/main-window.html"),
          "settings-window": resolve(__dirname, "renderer/settings-window.html"),
          "session-window": resolve(__dirname, "renderer/session-window.html"),
        },
      },
    },
    resolve: {
      alias: {
        "@renderer": resolve(__dirname, "renderer"),
        "@shared": resolve(__dirname, "renderer/shared"),
        "@main": resolve(__dirname, "main"),
      },
    },
    // noVNC uses top-level await. Production builds already target Electron's Chromium,
    // but the dev server's dependency pre-bundler defaults to older browsers and fails.
    optimizeDeps: {
      rolldownOptions: { transform: { target: "esnext" } },
    },
    plugins: [react(), tailwindcss(), rendererCsp()],
  },
});
