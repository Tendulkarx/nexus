import * as React from "react";
import { RadioGroup as Rx } from "radix-ui";
import { cn } from "../cn";
import { focusRing } from "./primitives";

interface RadioGroupProps extends React.ComponentPropsWithoutRef<typeof Rx.Root> {
  orientation?: "horizontal" | "vertical";
}

export function RadioGroup({ orientation = "vertical", className, ...props }: RadioGroupProps) {
  return (
    <Rx.Root
      className={cn("flex gap-3", orientation === "horizontal" ? "flex-row items-center" : "flex-col", className)}
      {...props}
    />
  );
}

export const RadioGroupItem = React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<typeof Rx.Item>>(
  ({ className, ...props }, ref) => (
    <Rx.Item
      ref={ref}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full border border-field transition-colors",
        focusRing,
        "data-[state=checked]:border-accent-fill disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Rx.Indicator className="size-2 rounded-full bg-accent-fill" />
    </Rx.Item>
  ),
);
RadioGroupItem.displayName = "RadioGroupItem";
