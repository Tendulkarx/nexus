import * as React from "react";
import { Group, Panel as RxPanel, Separator } from "react-resizable-panels";
import { cn } from "../cn";

interface PanelGroupProps extends Omit<React.ComponentPropsWithoutRef<typeof Group>, "orientation"> {
  direction?: "horizontal" | "vertical";
}

/** Resizable dual-pane layout. */
export function PanelGroup({ className, children, direction = "horizontal", ...props }: PanelGroupProps) {
  return (
    <Group
      orientation={direction}
      // The pointer target around each 1px handle: 5px either side.
      resizeTargetMinimumSize={{ fine: 11, coarse: 21 }}
      className={cn("flex", className)}
      {...props}
    >
      {React.Children.toArray(children).flatMap((child, i) =>
        i === 0
          ? [child]
          : [
              <Separator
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
    </Group>
  );
}

interface PanelProps extends Omit<React.ComponentPropsWithoutRef<typeof RxPanel>, "minSize"> {
  /** In tenths of a percent of the group (120 = 12%), capped at 40%. */
  minSize?: number;
}

export function Panel({ minSize, className, style, ...props }: PanelProps) {
  return (
    <RxPanel
      minSize={minSize ? `${Math.min(40, minSize / 10)}%` : undefined}
      className={cn("min-w-0", className)}
      // The library makes panels scroll by default; ours clip, and their content scrolls itself.
      style={{ overflow: "hidden", ...style }}
      {...props}
    />
  );
}
