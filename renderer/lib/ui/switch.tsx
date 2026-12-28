import * as React from "react";
import { Switch as Rx } from "radix-ui";
import { cn } from "../cn";
import { useFieldControlId } from "./field-context";
import { focusRing } from "./primitives";

interface SwitchProps extends React.ComponentPropsWithoutRef<typeof Rx.Root> {
  size?: "small" | "default";
}

/** On/off switch (Radix Switch): for settings that apply immediately. Use Checkbox inside forms that save later. */
export const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ size = "default", className, id, ...props }, ref) => (
    <Rx.Root
      ref={ref}
      id={useFieldControlId(id)}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full transition-colors",
        focusRing,
        "bg-control data-[state=checked]:bg-accent-fill disabled:opacity-40",
        size === "small" ? "h-4 w-7" : "h-5 w-9",
        className,
      )}
      {...props}
    >
      <Rx.Thumb
        className={cn(
          "block rounded-full bg-white shadow ring-1 ring-black/5 transition-transform",
          size === "small"
            ? "size-3 translate-x-0.5 data-[state=checked]:translate-x-3.5"
            : "size-4 translate-x-0.5 data-[state=checked]:translate-x-[18px]",
        )}
      />
    </Rx.Root>
  ),
);
Switch.displayName = "Switch";
