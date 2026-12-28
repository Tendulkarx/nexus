import * as React from "react";
import { Dialog as RxDialog, AlertDialog as RxAlertDialog } from "radix-ui";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { cn } from "../cn";
import { useNativeOverlay } from "../native-overlay-store";
import { Button } from "./primitives";
import { ToastNotices } from "./toast";

const SIZE_CLASSES = {
  small: "max-w-sm",
  medium: "max-w-lg",
  large: "max-w-2xl",
  xlarge: "max-w-5xl",
} as const;

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** A sentence under the title saying what the dialog is for (Radix Description, read by VoiceOver). */
  description?: React.ReactNode;
  size?: keyof typeof SIZE_CLASSES;
  confirmLabel?: string;
  confirmVariant?: "accent" | "destructive" | "filled";
  confirmDisabled?: boolean;
  onConfirm?: () => void;
  /**
   * Wrap the body and buttons in a <form>: Return in any field submits, which
   * runs onConfirm (unless confirmDisabled). Use it whenever the dialog has a
   * confirm action and text fields.
   */
  form?: boolean;
  /** Hide the Cancel button, for dialogs whose only action is Done/Close. */
  hideCancel?: boolean;
  cancelLabel?: string;
  /** Shown at the left of the button row (e.g. a "Remember password" checkbox). */
  footerAccessory?: React.ReactNode;
  /** Puts the keyboard focus back when the dialog closes. Without it the focus is lost to the page. */
  onCloseFocus?: () => void;
  children: React.ReactNode;
}

/**
 * Higher-level modal dialog: a titled panel with body content and an
 * optional confirm action (callers pass `children` as the body, not as
 * `Dialog.Content` composition).
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  size = "medium",
  confirmLabel,
  confirmVariant = "accent",
  confirmDisabled,
  onConfirm,
  form = false,
  hideCancel = false,
  cancelLabel = "Cancel",
  footerAccessory,
  onCloseFocus,
  children,
}: DialogProps) {
  useNativeOverlay(open); // hides the native Remote Desktop view, which would otherwise cover this

  const footer = confirmLabel ? (
    <div className="flex shrink-0 items-center justify-end gap-2 border-t border-separator px-4 py-3">
      {footerAccessory && <div className="mr-auto flex min-w-0 items-center">{footerAccessory}</div>}
      {!hideCancel && (
        <RxDialog.Close asChild>
          <Button variant="filled">{cancelLabel}</Button>
        </RxDialog.Close>
      )}
      <Button
        type={form ? "submit" : "button"}
        variant={confirmVariant === "destructive" ? "destructive" : confirmVariant === "filled" ? "filled" : "accent"}
        disabled={confirmDisabled}
        onClick={form ? undefined : onConfirm}
      >
        {confirmLabel}
      </Button>
    </div>
  ) : null;

  const body = <div className="max-h-[70vh] min-h-0 overflow-y-auto">{children}</div>;

  return (
    <RxDialog.Root open={open} onOpenChange={onOpenChange}>
      <RxDialog.Portal>
        <RxDialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <RxDialog.Content
          // Without a description Radix wants aria-describedby explicitly unset, or it logs a warning.
          {...(description ? {} : { "aria-describedby": undefined })}
          onCloseAutoFocus={(e) => {
            if (!onCloseFocus) return;
            e.preventDefault();
            onCloseFocus();
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex max-h-[calc(100dvh-1rem)] flex-col rounded-card border border-field bg-popover shadow-xl outline-none",
            SIZE_CLASSES[size],
          )}
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-separator px-4 py-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <RxDialog.Title className="text-sm font-semibold text-primary">{title}</RxDialog.Title>
              {description && (
                <RxDialog.Description className="text-xs text-secondary">{description}</RxDialog.Description>
              )}
            </div>
            <RxDialog.Close asChild>
              <Button variant="transparent" size="small" iconOnly aria-label="Close" className="-mr-1 shrink-0">
                <XIcon className="size-3.5" />
              </Button>
            </RxDialog.Close>
          </div>

          {form ? (
            <form
              className="flex min-h-0 flex-col"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (!confirmDisabled) onConfirm?.();
              }}
            >
              {body}
              <ToastNotices />
              {footer}
            </form>
          ) : (
            <>
              {body}
              <ToastNotices />
              {footer}
            </>
          )}
        </RxDialog.Content>
      </RxDialog.Portal>
    </RxDialog.Root>
  );
}

interface AlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  confirmVariant?: "accent" | "destructive";
  /** Renders a visibly alarming variant (red border/ring, warning icon) — for genuine security warnings like a changed RDP/SSH fingerprint, not routine confirmations. */
  danger?: boolean;
  onConfirm: () => void;
}

export function AlertDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Confirm",
  confirmVariant = "accent",
  danger = false,
  onConfirm,
}: AlertDialogProps) {
  useNativeOverlay(open); // hides the native Remote Desktop view, which would otherwise cover this
  return (
    <RxAlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <RxAlertDialog.Portal>
        <RxAlertDialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <RxAlertDialog.Content
          className={cn(
            "fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-sm max-h-[calc(100dvh-1rem)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-card border p-4 shadow-xl outline-none",
            danger ? "border-support-red ring-2 ring-support-red/40 bg-popover" : "border-field bg-popover",
          )}
        >
          <div className="flex items-center gap-2">
            {danger && <TriangleAlertIcon className="size-4 shrink-0 text-support-red" />}
            <RxAlertDialog.Title
              className={cn("text-sm font-semibold", danger ? "text-support-red" : "text-primary")}
            >
              {title}
            </RxAlertDialog.Title>
          </div>
          {description && (
            <RxAlertDialog.Description className="mt-2 whitespace-pre-line text-sm text-secondary">
              {description}
            </RxAlertDialog.Description>
          )}
          <ToastNotices className="mt-3 rounded-medium border-t-0 px-3" />
          <div className="mt-4 flex items-center justify-end gap-2">
            <RxAlertDialog.Cancel asChild>
              <Button variant="filled">Cancel</Button>
            </RxAlertDialog.Cancel>
            <RxAlertDialog.Action asChild>
              <Button variant={confirmVariant === "destructive" ? "destructive" : "accent"} onClick={onConfirm}>
                {confirmLabel}
              </Button>
            </RxAlertDialog.Action>
          </div>
        </RxAlertDialog.Content>
      </RxAlertDialog.Portal>
    </RxAlertDialog.Root>
  );
}
