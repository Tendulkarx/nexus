import * as React from "react";
import { PanelGroup as Rx, Panel as RxPanel, PanelResizeHandle } from "react-resizable-panels";
import { cn } from "../cn";

interface PanelGroupProps extends Omit<React.ComponentPropsWithoutRef<typeof Rx>, "direction"> {
  storageKey?: string;
  direction?: React.ComponentPropsWithoutRef<typeof Rx>["direction"];
}

/** Resizable dual-pane layout. */
export function PanelGroup({ storageKey, className, children, direction = "horizontal", ...props }: PanelGroupProps) {
  return (
    <Rx
      direction={direction}
      autoSaveId={storageKey}
      className={cn("flex", className)}
      {...props}
    >
      {React.Children.toArray(children).flatMap((child, i) =>
        i === 0
          ? [child]
          : [
              <PanelResizeHandle
                key={`handle-${i}`}
                // The library takes the pointer up to 5px around this element, so it's inset by that much at both
                // ends (the line itself isn't): otherwise it steals the middle of the resize handles next to the group.
                className={cn(
                  "relative shrink-0 before:absolute before:bg-separator before:transition-colors hover:before:bg-accent/50",
                  direction === "vertical"
                    ? "mx-[5px] h-px cursor-row-resize before:inset-y-0 before:-inset-x-[5px]"
                    : "my-[5px] w-px cursor-col-resize before:inset-x-0 before:-inset-y-[5px]",
                )}
              />,
              child,
            ],
      )}
    </Rx>
  );
}

interface PanelProps extends React.ComponentPropsWithoutRef<typeof RxPanel> {
  /** Pixel-ish minimum hint from the original API; react-resizable-panels uses percentages. */
  minSize?: number;
}

export function Panel({ minSize, className, ...props }: PanelProps) {
  return <RxPanel minSize={minSize ? Math.min(40, minSize / 10) : undefined} className={cn("min-w-0", className)} {...props} />;
}
