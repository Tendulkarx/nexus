/**
 * The file browser's own modal: a title, an optional description, a body and
 * a footer the caller fills — so a dialog can have exactly one way out
 * ("Done") instead of lib/ui's Dialog, which always adds a header ✕ and a
 * Cancel. With `onSubmit` the panel is a real <form>, so Return submits it.
 * Local to the files area (lib/ui is owned elsewhere); built on the same
 * Radix Dialog and tokens, and hides the native Remote Desktop view like
 * lib/ui's dialogs do.
 */
import * as React from "react";
import { Dialog as RxDialog } from "radix-ui";
import { cn } from "@renderer/lib/cn";
import { useNativeOverlay } from "@renderer/lib/native-overlay-store";
import { ToastNotices } from "@renderer/lib/ui";

const SIZES = { small: "max-w-sm", medium: "max-w-lg", large: "max-w-2xl" } as const;

interface PaneDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  size?: keyof typeof SIZES;
  /** Buttons along the bottom, right-aligned. */
  footer?: React.ReactNode;
  /** Makes the panel a form: Return in a field (or a type="submit" button) calls this. */
  onSubmit?: () => void;
  /** Lets Escape / clicking outside close it only when true (e.g. not while work is running). */
  dismissible?: boolean;
  children?: React.ReactNode;
  className?: string;
}

export function PaneDialog({
  open,
  onOpenChange,
  title,
  description,
  size = "medium",
  footer,
  onSubmit,
  dismissible = true,
  children,
  className,
}: PaneDialogProps) {
  useNativeOverlay(open);
  const body = (
    <>
      <div className="shrink-0 border-b border-separator px-4 py-3">
        <RxDialog.Title className="text-sm font-semibold text-primary">{title}</RxDialog.Title>
        {description && (
          <RxDialog.Description className="mt-1 text-xs text-secondary whitespace-pre-line select-text">
            {description}
          </RxDialog.Description>
        )}
      </div>
      {children !== undefined && <div className="max-h-[70vh] min-h-0 overflow-y-auto">{children}</div>}
      <ToastNotices />
      {footer && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-separator px-4 py-3">{footer}</div>
      )}
    </>
  );
  return (
    <RxDialog.Root open={open} onOpenChange={onOpenChange}>
      <RxDialog.Portal>
        <RxDialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <RxDialog.Content
          // Radix warns about a missing Description unless told there is none on purpose.
          {...(description ? {} : { "aria-describedby": undefined })}
          onEscapeKeyDown={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex max-h-[calc(100dvh-1rem)] flex-col rounded-card border border-field bg-popover shadow-xl outline-none",
            SIZES[size],
            className,
          )}
        >
          {onSubmit ? (
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(e) => {
                e.preventDefault();
                onSubmit();
              }}
            >
              {body}
            </form>
          ) : (
            body
          )}
        </RxDialog.Content>
      </RxDialog.Portal>
    </RxDialog.Root>
  );
}

/** A footer button that closes the dialog (Radix's Close), e.g. "Done" or "Cancel". */
export const PaneDialogClose = RxDialog.Close;
