import * as React from "react";
import { CircleAlertIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { Toaster as SonnerToaster, toast as sonner } from "sonner";
import { cn } from "@renderer/lib/cn";
import { getNativeOverlayCount, subscribeNativeOverlays } from "@renderer/lib/native-overlay-store";
import { ToastCenter, type ToastItem, type ToastOptions, type ToastType } from "@renderer/lib/toast-center";
import { TOAST_BOTTOM_VAR } from "@renderer/lib/toast-clearance";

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
  "--width": "var(--toast-width)",
} as React.CSSProperties;

/** Where they're drawn. */
const LAYER = {
  // Under the z-50 of dialogs and open lists, so a notification can never cover their controls.
  zIndex: 40,
  // An open list makes the rest of the page ignore clicks; what's drawn on top must still take its own.
  pointerEvents: "auto",
} as const;

const center = new ToastCenter(
  {
    show: (item) => {
      const show = item.type === "default" ? sonner : sonner[item.type];
      // A function, because Sonner draws an element on its own, without the icon and description.
      show(() => <DrawnTitle item={item} />, {
        id: item.key,
        description: item.description,
        action: item.action && {
          label: item.action.label,
          onClick: () => {
            center.closed(item.key);
            item.action?.onClick();
          },
        },
        // ToastCenter keeps the time: Sonner's keeps running while a dialog hides it.
        duration: Infinity,
        onDismiss: () => center.closed(item.key),
      });
    },
    hide: (key) => void sonner.dismiss(key),
  },
  () => document.querySelector(HELD) !== null,
);
const HELD = ["[data-sonner-toast]", "[data-toast-notice]"].map((s) => `${s}:is(:hover, :has(:focus-visible))`).join();

/** Sonner draws a toast a moment after it's raised, and ignores a dismissal that comes before that. */
function DrawnTitle({ item }: { item: ToastItem }) {
  React.useLayoutEffect(() => center.shown(item.key), [item.key]);
  return item.title;
}

const syncModal = () => center.setModalOpen(getNativeOverlayCount() > 0);
subscribeNativeOverlays(syncModal);

const raise = (type: ToastType) => (title: React.ReactNode, options?: ToastOptions) =>
  center.raise(type, title, options);

/** Raises a notification: `toast("Saved")`, `toast.error("Couldn't save", { description })`. */
export const toast = Object.assign(raise("default"), {
  success: raise("success"),
  info: raise("info"),
  warning: raise("warning"),
  error: raise("error"),
  dismiss: (id?: string | number) => center.dismiss(id),
});

const useToasts = () => React.useSyncExternalStore(center.subscribe, center.getSnapshot, center.getSnapshot);

/**
 * App-wide toasts. "system" follows prefers-color-scheme, which Electron keeps
 * in step with the app's theme (System, Light or Dark in Settings), the same
 * signal the `.dark` class comes from. Bottom right, above the status bar and
 * clear of the terminal's buttons (toast-clearance.ts), for five seconds; a toast that must be read passes `duration: Infinity`.
 * One at a time, newest first, with a count of the rest, and none while a dialog is open (toast-center.ts).
 * Short windows get a compact one with all of its text. `statusBar={false}`: the window has no status bar to clear.
 */
export function Toaster({ statusBar = true }: { statusBar?: boolean }) {
  const rest = statusBar ? "var(--toast-rest)" : "0.5rem";
  const { items, modalOpen } = useToasts();
  const more = items.length - 1;
  return (
    <SonnerToaster
      theme="system"
      position="bottom-right"
      offset={{ right: "var(--toast-side)", bottom: `var(${TOAST_BOTTOM_VAR}, ${rest})` }}
      visibleToasts={1}
      gap={8}
      richColors
      closeButton
      style={
        {
          ...TOAST_STYLE,
          ...LAYER,
          transform: "none", // Sonner lifts a stack on hover
          visibility: modalOpen ? "hidden" : "visible",
          "--toast-more": more > 0 ? `"${more} more"` : "none",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          // Sonner measures a toast once and applies that on hover, which is wrong once the width changes: hence h-auto.
          toast: cn(
            "font-sans text-sm shadow-lg h-auto! data-[visible=false]:invisible",
            "data-[front=true]:after:content-(--toast-more)! after:left-auto! after:right-3! after:bottom-auto! after:-top-2! after:h-4! after:w-auto! after:rounded-full after:bg-accent-fill after:px-1.5 after:text-[10px] after:leading-4 after:font-medium after:text-accent-foreground",
            "short-window:gap-2! short-window:px-3! short-window:py-1.5! short-window:text-xs!",
          ),
          title: "font-medium",
          description: "select-text",
          actionButton: "font-medium",
        },
      }}
    />
  );
}

/** Slots of the open dialogs, the topmost last. */
let slots: readonly symbol[] = [];
const slotListeners = new Set<() => void>();
function setSlots(next: readonly symbol[]) {
  slots = next;
  for (const listener of slotListeners) listener();
}
function subscribeSlots(listener: () => void) {
  slotListeners.add(listener);
  return () => void slotListeners.delete(listener);
}

/**
 * Where a dialog shows the errors and warnings raised while it's open, in its own layout so they push its buttons
 * aside instead of covering them. Every modal needs one: the corner is hidden then. With several open, the top one's is used.
 */
export function ToastNotices({ className }: { className?: string }) {
  const [slot] = React.useState(() => Symbol());
  React.useLayoutEffect(() => {
    setSlots([...slots, slot]);
    return () => setSlots(slots.filter((other) => other !== slot));
  }, [slot]);
  const top = React.useSyncExternalStore(subscribeSlots, () => slots[slots.length - 1] === slot);
  const { notices } = useToasts();
  const item = notices[0];
  const Icon = item?.type === "warning" ? TriangleAlertIcon : CircleAlertIcon;
  return (
    <div role="alert" className="shrink-0 last:*:rounded-b-card">
      {top && item && (
        <div
          data-toast-notice
          className={cn(
            "flex items-start gap-2 border-t border-separator px-4 py-2 text-xs text-primary",
            item.type === "warning" ? "bg-support-yellow/15" : "bg-support-red/15",
            className,
          )}
        >
          <Icon
            aria-hidden
            className={cn(
              "mt-0.5 size-3.5 shrink-0",
              item.type === "warning" ? "text-support-yellow" : "text-support-red",
            )}
          />
          <div className="max-h-20 min-w-0 flex-1 overflow-y-auto wrap-anywhere select-text">
            <div className="font-medium">{item.title}</div>
            {item.description && <div className="text-secondary">{item.description}</div>}
          </div>
          {notices.length > 1 && <span className="shrink-0 text-secondary">{notices.length - 1} more</span>}
          <button
            type="button"
            aria-label="Dismiss message"
            onClick={() => center.dismiss(item.id)}
            className="-mr-1 shrink-0 rounded p-0.5 text-secondary outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-focus"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
