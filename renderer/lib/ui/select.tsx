import * as React from "react";
import { Select as Rx } from "radix-ui";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "../cn";
import { useFieldControlId } from "./field-context";
import { focusRing } from "./primitives";

export const Select = Rx.Root;

interface SelectTriggerProps extends React.ComponentPropsWithoutRef<typeof Rx.Trigger> {
  variant?: "default" | "filled";
  size?: "small" | "default";
}

export const SelectTrigger = React.forwardRef<HTMLButtonElement, SelectTriggerProps>(
  ({ variant = "default", size = "default", className, children, id, ...props }, ref) => (
    <Rx.Trigger
      ref={ref}
      id={useFieldControlId(id)}
      className={cn(
        "inline-flex items-center justify-between gap-1.5 rounded-medium border border-field bg-transparent text-left",
        focusRing,
        "focus-visible:border-accent data-[placeholder]:text-tertiary disabled:opacity-50",
        "aria-[invalid=true]:border-support-red",
        variant === "filled" && "bg-control border-field/70",
        size === "small" ? "h-7 px-2 text-xs" : "h-8 px-2.5 text-sm",
        className,
      )}
      {...props}
    >
      {children}
      <Rx.Icon asChild>
        <ChevronDownIcon className="size-3.5 text-tertiary" />
      </Rx.Icon>
    </Rx.Trigger>
  ),
);
SelectTrigger.displayName = "SelectTrigger";

export const SelectValue = Rx.Value;

export function SelectContent({ children, className, ...props }: React.ComponentPropsWithoutRef<typeof Rx.Content>) {
  return (
    <Rx.Portal>
      <Rx.Content
        className={cn(
          "z-50 overflow-hidden rounded-medium border border-field bg-popover shadow-lg",
          className,
        )}
        {...props}
      >
        <Rx.Viewport className="p-1">{children}</Rx.Viewport>
      </Rx.Content>
    </Rx.Portal>
  );
}

export const SelectItem = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof Rx.Item>>(
  ({ className, children, ...props }, ref) => (
    <Rx.Item
      ref={ref}
      className={cn(
        "relative flex cursor-default select-none items-center rounded-[5px] py-1 pl-6 pr-2 text-sm outline-none",
        // Mac menus highlight the item under the pointer or keyboard in the accent colour.
        "data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground",
        "data-[disabled]:opacity-50 data-[disabled]:pointer-events-none",
        className,
      )}
      {...props}
    >
      <span className="absolute left-1.5 flex size-3.5 items-center justify-center">
        <Rx.ItemIndicator>
          <CheckIcon className="size-3.5" />
        </Rx.ItemIndicator>
      </span>
      <Rx.ItemText>{children}</Rx.ItemText>
    </Rx.Item>
  ),
);
SelectItem.displayName = "SelectItem";
