/**
 * Small local design-system primitives built on class-variance-authority +
 * Tailwind, matching the exact prop surface the app's views are written against.
 */
import * as React from "react";
import { Checkbox as RxCheckbox } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { CheckIcon } from "lucide-react";
import { cn } from "../cn";
import { useFieldControlId } from "./field-context";

// ── Text ─────────────────────────────────────────────────────────────────

const textVariants = cva("", {
  variants: {
    variant: {
      default: "text-sm",
      strong: "text-sm font-semibold",
      small: "text-xs",
      "small-strong": "text-xs font-semibold",
    },
    color: {
      primary: "text-primary",
      secondary: "text-secondary",
      tertiary: "text-tertiary",
      quaternary: "text-quaternary",
    },
  },
  defaultVariants: { variant: "default", color: "primary" },
});

interface TextProps
  extends Omit<React.HTMLAttributes<HTMLElement>, "color">,
    VariantProps<typeof textVariants> {
  as?: React.ElementType;
  truncate?: boolean;
}

export function Text({ as: As = "span", variant, color, truncate, className, ...props }: TextProps) {
  return <As className={cn(textVariants({ variant, color }), truncate && "truncate", className)} {...props} />;
}

// ── Focus ring ───────────────────────────────────────────────────────────

/** The one keyboard-focus ring every interactive primitive uses (accent at 50%). */
export const focusRing =
  "outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-0";

// ── Badge ────────────────────────────────────────────────────────────────

export type BadgeColor =
  | "blue"
  | "green"
  | "purple"
  | "orange"
  | "secondary"
  | "primary"
  | "red"
  | "yellow"
  | "magenta"
  | "teal";

const BADGE_COLORS: Record<BadgeColor, string> = {
  blue: "bg-support-blue/15 text-support-blue",
  green: "bg-support-green/15 text-support-green",
  purple: "bg-support-purple/15 text-support-purple",
  orange: "bg-support-orange/15 text-support-orange",
  red: "bg-support-red/15 text-support-red",
  yellow: "bg-support-yellow/15 text-support-yellow",
  magenta: "bg-support-magenta/15 text-support-magenta",
  teal: "bg-support-teal/15 text-support-teal",
  primary: "bg-accent/15 text-accent",
  secondary: "bg-control text-secondary",
};

interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  color?: BadgeColor;
  size?: "small" | "default";
}

export function Badge({ color = "secondary", size = "default", className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full font-medium",
        size === "small" ? "px-1.5 py-0.5 text-[10px] leading-3" : "px-2 py-0.5 text-xs",
        BADGE_COLORS[color],
        className,
      )}
      {...props}
    />
  );
}

// ── Button ───────────────────────────────────────────────────────────────

const buttonVariants = cva(
  cn(
    "inline-flex items-center justify-center gap-1.5 rounded-medium font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none select-none",
    focusRing,
  ),
  {
    variants: {
      variant: {
        accent: "bg-accent-fill text-accent-foreground hover:bg-accent-fill/90",
        filled: "bg-control hover:bg-control/80 text-primary",
        glass: "bg-white/10 hover:bg-white/20 text-primary backdrop-blur",
        transparent: "hover:bg-control-subtle text-primary",
        destructive: "bg-danger text-white hover:bg-danger/90",
      },
      size: {
        small: "h-7 px-2.5 text-xs",
        medium: "h-8 px-3 text-sm",
        large: "h-9 px-3.5 text-sm",
        default: "h-8 px-3 text-sm",
      },
      iconOnly: {
        true: "px-0 aspect-square",
        false: "",
      },
    },
    defaultVariants: { variant: "filled", size: "medium", iconOnly: false },
  },
);

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ variant, size, iconOnly, className, type = "button", ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size, iconOnly }), className)}
      {...props}
    />
  ),
);
Button.displayName = "Button";

// ── Input ────────────────────────────────────────────────────────────────

/** Shared look of text fields (Input, Textarea): border, focus ring, invalid state. */
const fieldClasses = cn(
  "w-full rounded-medium border border-field bg-transparent outline-none transition-colors",
  "focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus",
  "aria-[invalid=true]:border-support-red aria-[invalid=true]:focus-visible:ring-support-red/40",
  "placeholder:text-tertiary disabled:opacity-50",
);

interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  variant?: "default" | "filled";
  size?: "small" | "default";
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ variant = "default", size = "default", className, id, ...props }, ref) => (
    <input
      ref={ref}
      id={useFieldControlId(id)}
      className={cn(
        fieldClasses,
        variant === "filled" && "bg-control border-field/70",
        size === "small" ? "h-7 px-2 text-xs" : "h-8 px-2.5 text-sm",
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = "Input";

// ── Textarea ─────────────────────────────────────────────────────────────

interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  variant?: "default" | "filled";
  /** Monospaced, for commands and file contents. */
  mono?: boolean;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ variant = "default", mono, className, id, rows = 3, ...props }, ref) => (
    <textarea
      ref={ref}
      id={useFieldControlId(id)}
      rows={rows}
      className={cn(
        fieldClasses,
        "px-2.5 py-1.5 text-sm resize-y",
        variant === "filled" && "bg-control border-field/70",
        mono && "font-mono",
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = "Textarea";

// ── Checkbox ─────────────────────────────────────────────────────────────

export const Checkbox = React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<typeof RxCheckbox.Root>>(
  ({ className, id, ...props }, ref) => (
    <RxCheckbox.Root
      ref={ref}
      id={useFieldControlId(id)}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-field transition-colors",
        focusRing,
        "data-[state=checked]:border-accent-fill data-[state=checked]:bg-accent-fill",
        "disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <RxCheckbox.Indicator>
        <CheckIcon className="size-3 text-accent-foreground" strokeWidth={2.5} />
      </RxCheckbox.Indicator>
    </RxCheckbox.Root>
  ),
);
Checkbox.displayName = "Checkbox";

// ── Label ────────────────────────────────────────────────────────────────

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn("flex items-center gap-1.5 text-sm text-secondary", className)} {...props} />;
}

// ── Status ───────────────────────────────────────────────────────────────

interface StatusProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: "error" | "warning" | "info";
}

export function Status({ variant = "info", className, ...props }: StatusProps) {
  const colors: Record<NonNullable<StatusProps["variant"]>, string> = {
    error: "bg-support-red/15 text-support-red select-text",
    warning: "bg-support-yellow/15 text-support-yellow",
    info: "bg-control text-secondary",
  };
  return (
    <div
      className={cn("rounded-medium px-2 py-1 text-xs font-medium", colors[variant], className)}
      {...props}
    />
  );
}
