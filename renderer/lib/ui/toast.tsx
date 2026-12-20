import type * as React from "react";
import { Toaster as SonnerToaster, toast } from "sonner";

/**
 * Sonner's colours, mapped to the theme tokens so toasts match the window in
 * light and dark (the variables follow the `.dark` class on <html>).
 */
const TOAST_STYLE = {
  "--normal-bg": "var(--bg-secondary)",
  "--normal-border": "color-mix(in oklab, var(--fg) 18%, transparent)",
  "--normal-text": "var(--fg)",
  "--success-bg": "color-mix(in oklab, var(--support-green) 14%, var(--bg-secondary))",
  "--success-border": "color-mix(in oklab, var(--support-green) 40%, transparent)",
  "--success-text": "var(--fg)",
  "--error-bg": "color-mix(in oklab, var(--support-red) 14%, var(--bg-secondary))",
  "--error-border": "color-mix(in oklab, var(--support-red) 45%, transparent)",
  "--error-text": "var(--fg)",
  "--warning-bg": "color-mix(in oklab, var(--support-yellow) 14%, var(--bg-secondary))",
  "--warning-border": "color-mix(in oklab, var(--support-yellow) 45%, transparent)",
  "--warning-text": "var(--fg)",
  "--info-bg": "var(--bg-secondary)",
  "--info-border": "color-mix(in oklab, var(--fg) 18%, transparent)",
  "--info-text": "var(--fg)",
  "--border-radius": "0.75rem",
} as React.CSSProperties;

/**
 * App-wide toasts. "system" follows prefers-color-scheme, which Electron keeps
 * in step with the app's theme (System, Light or Dark in Settings), the same
 * signal the `.dark` class comes from. Bottom right, above the status bar,
 * five seconds; a toast that must be read passes `duration: Infinity`.
 */
export function Toaster() {
  return (
    <SonnerToaster
      theme="system"
      position="bottom-right"
      offset={36}
      duration={5000}
      visibleToasts={4}
      richColors
      closeButton
      style={TOAST_STYLE}
      toastOptions={{
        classNames: {
          toast: "font-sans text-sm shadow-lg",
          title: "font-medium",
          description: "select-text",
          actionButton: "font-medium",
        },
      }}
    />
  );
}

export { toast };
