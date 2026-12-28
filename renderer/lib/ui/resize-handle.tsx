/**
 * The gap between two panels, draggable. Drag it, focus it and use the arrow keys (Shift for bigger steps), or
 * double-click to go back to the default size. The gap itself is thin; the area that takes the pointer is wider.
 */
import * as React from "react";
import { cn } from "../cn";

interface ResizeHandleProps {
  /** "column": sits between left and right panels. "row": between upper and lower ones. */
  between: "column" | "row";
  /** What it resizes, for VoiceOver. */
  label: string;
  /** Which neighbour `size` describes: the one before the handle (left, upper) or after it. */
  sizes: "before" | "after";
  /** The size to announce (px or percent). */
  value: number;
  /** New size in px of the described neighbour. Measured from the screen, so a clamped panel follows the pointer. */
  onResize: (px: number) => void;
  onReset: () => void;
  className?: string;
}

const STEP = 16;

export function ResizeHandle({ between, label, sizes, value, onResize, onReset, className }: ResizeHandleProps) {
  const drag = React.useRef<{ pointer: number; size: number } | null>(null);
  const column = between === "column";
  const direction = sizes === "before" ? 1 : -1;

  /** The nearest panel on the described side; hidden siblings in between don't count. */
  function measured(handle: HTMLElement): number {
    let el = sizes === "before" ? handle.previousElementSibling : handle.nextElementSibling;
    while (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return column ? rect.width : rect.height;
      el = sizes === "before" ? el.previousElementSibling : el.nextElementSibling;
    }
    return 0;
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={column ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(value)}
      title="Drag to resize; double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        // Keeps the keyboard focus (and any selection) where it was.
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointer: column ? e.clientX : e.clientY, size: measured(e.currentTarget) };
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const moved = (column ? e.clientX : e.clientY) - drag.current.pointer;
        if (moved !== 0) onResize(drag.current.size + moved * direction);
      }}
      onPointerUp={() => (drag.current = null)}
      onLostPointerCapture={() => (drag.current = null)}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const back = column ? "ArrowLeft" : "ArrowUp";
        const forward = column ? "ArrowRight" : "ArrowDown";
        if (e.key === "Enter") onReset();
        else if (e.key === back || e.key === forward) {
          const step = (e.shiftKey ? STEP * 4 : STEP) * (e.key === forward ? 1 : -1);
          onResize(measured(e.currentTarget) + step * direction);
        } else return;
        e.preventDefault();
      }}
      className={cn(
        "no-drag group relative z-10 flex shrink-0 touch-none items-center justify-center outline-none",
        "before:absolute before:content-['']",
        column
          ? "w-1 cursor-col-resize before:inset-y-0 before:-inset-x-[3px]"
          : "h-1.5 cursor-row-resize before:inset-x-0 before:-inset-y-[3px]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none rounded-full transition-colors group-hover:bg-focus group-focus-visible:bg-focus group-active:bg-focus",
          column ? "h-full w-0.5" : "h-[3px] w-9 bg-control group-focus-visible:w-full",
        )}
      />
    </div>
  );
}
