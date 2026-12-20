import * as React from "react";
import { RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "../cn";
import { Button } from "./primitives";

interface ErrorStateProps {
  /** One plain sentence: "Couldn't load your connections." */
  title: string;
  /** The underlying reason, selectable so it can be copied into a bug report. */
  detail?: string | null;
  /** Shows a Retry button. */
  onRetry?: () => void;
  retryLabel?: string;
  /** Replaces the warning icon. */
  icon?: React.ComponentType<{ className?: string }>;
  /** More actions next to Retry. */
  actions?: React.ReactNode;
  placement?: "center" | "top";
  className?: string;
}

/** A failed load or action, in words, with a way to try again. */
export function ErrorState({
  title,
  detail,
  onRetry,
  retryLabel = "Try Again",
  icon: Icon = TriangleAlertIcon,
  actions,
  placement = "center",
  className,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-center gap-2 p-8 text-center",
        placement === "center" ? "h-full justify-center" : "justify-start",
        className,
      )}
    >
      <Icon className="mb-1 size-7 text-support-red" aria-hidden="true" />
      <p className="text-sm font-medium text-primary">{title}</p>
      {detail && <p className="max-w-sm text-xs text-secondary select-text break-words">{detail}</p>}
      {(onRetry || actions) && (
        <div className="mt-2 flex items-center gap-2">
          {onRetry && (
            <Button variant="filled" size="small" onClick={onRetry}>
              <RotateCwIcon className="size-3.5" />
              {retryLabel}
            </Button>
          )}
          {actions}
        </div>
      )}
    </div>
  );
}
