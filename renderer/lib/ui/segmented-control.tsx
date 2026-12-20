import * as React from "react";
import { ToggleGroup as Rx } from "radix-ui";
import { cn } from "../cn";
import { focusRing } from "./primitives";

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: React.ReactNode;
  /** Optional Lucide icon shown before the label. */
  icon?: React.ComponentType<{ className?: string }>;
  disabled?: boolean;
  /** Accessible name when the label is only an icon. */
  "aria-label"?: string;
}

interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedControlOption<T>[];
  size?: "small" | "default";
  /** Names the group for VoiceOver ("Sign-in method"). */
  "aria-label"?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * A Mac segmented control: pick exactly one of a few options (Radix
 * ToggleGroup, single). Clicking the selected segment keeps it selected.
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  size = "default",
  disabled,
  className,
  ...aria
}: SegmentedControlProps<T>) {
  return (
    <Rx.Root
      type="single"
      value={value}
      // Radix reports "" when the selected item is clicked again; keep the current value.
      onValueChange={(next) => {
        if (next) onValueChange(next as T);
      }}
      disabled={disabled}
      className={cn("inline-flex w-fit items-center rounded-medium bg-control-subtle p-0.5", className)}
      {...aria}
    >
      {options.map(({ value: v, label, icon: Icon, disabled: itemDisabled, "aria-label": itemLabel }) => (
        <Rx.Item
          key={v}
          value={v}
          disabled={itemDisabled}
          aria-label={itemLabel}
          className={cn(
            "inline-flex items-center justify-center gap-1.5 rounded-[6px] transition-colors whitespace-nowrap",
            focusRing,
            size === "small" ? "h-6 px-2.5 text-xs" : "h-7 px-3 text-xs",
            "text-secondary hover:text-primary disabled:opacity-50 disabled:pointer-events-none",
            "data-[state=on]:bg-[var(--bg)] data-[state=on]:text-primary data-[state=on]:shadow-sm",
          )}
        >
          {Icon && <Icon className="size-3.5 shrink-0" />}
          {label}
        </Rx.Item>
      ))}
    </Rx.Root>
  );
}
