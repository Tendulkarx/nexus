import type { ReactElement, ReactNode } from "react";
import { Tooltip as Rx } from "radix-ui";

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <Rx.Provider delayDuration={400}>{children}</Rx.Provider>;
}

interface TooltipProps {
  /** What the tooltip says. */
  content: ReactNode;
  /** One focusable element (a Button); it becomes the trigger. */
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
}

/**
 * A small label shown on hover or keyboard focus. Needs TooltipProvider above
 * it (every window's root has one). Deliberately doesn't hide the native
 * Remote Desktop view the way dialogs do: flashing the remote screen for a
 * hover label would be worse than a label hidden behind it.
 */
export function Tooltip({ content, children, side = "bottom" }: TooltipProps) {
  return (
    <Rx.Root>
      <Rx.Trigger asChild>{children}</Rx.Trigger>
      <Rx.Portal>
        <Rx.Content
          side={side}
          sideOffset={6}
          className="z-50 rounded-[5px] border border-field bg-popover px-2 py-1 text-xs text-primary shadow-md"
        >
          {content}
        </Rx.Content>
      </Rx.Portal>
    </Rx.Root>
  );
}
