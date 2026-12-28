/**
 * Remote Desktop (RDP) resolution choices, and the desktop size each one asks
 * the server for. Pure and shared: main validates the choice and works out the
 * size, the renderer lists the choices and explains what the server did.
 *
 * Only single-monitor sizes are offered: the native view shows one desktop.
 */

export const DISPLAY_RESOLUTIONS = [
  "fit",
  "fit-retina",
  "1280x720",
  "1440x900",
  "1600x900",
  "1920x1080",
  "1920x1200",
  "2560x1440",
  "3840x2160",
] as const;

/** "fit" follows the pane, one remote pixel per point; "fit-retina" one per device pixel; the rest are fixed. */
export type DisplayResolution = (typeof DISPLAY_RESOLUTIONS)[number];

export function isDisplayResolution(value: unknown): value is DisplayResolution {
  return DISPLAY_RESOLUTIONS.includes(value as DisplayResolution);
}

export function resolutionLabel(resolution: DisplayResolution): string {
  if (resolution === "fit") return "Fit to window";
  if (resolution === "fit-retina") return "Fit to window (Retina)";
  return resolution.replace("x", " × ");
}

/** A desktop size to ask the server for; scalePercent is how large Windows draws its UI (200 on Retina). */
export interface DesktopSize {
  width: number;
  height: number;
  scalePercent: number;
}

/** The sizes the Display Control channel accepts (MS-RDPEDISP 2.2.2.2.1); widths must also be even. */
const MIN_SIDE = 200;
const MAX_SIDE = 8192;

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** `view` is the pane's size in points; `scaleFactor` is the display's device pixels per point. */
export function desktopSizeFor(
  resolution: DisplayResolution,
  view: { width: number; height: number },
  scaleFactor: number,
): DesktopSize {
  if (resolution !== "fit" && resolution !== "fit-retina") {
    const [width, height] = resolution.split("x").map(Number);
    return { width, height, scalePercent: 100 };
  }
  const scale = resolution === "fit-retina" ? clamp(scaleFactor, 1, 5) : 1;
  const side = (points: number) => clamp(Math.floor(points * scale), MIN_SIDE, MAX_SIDE);
  return {
    width: side(view.width) & ~1,
    height: side(view.height),
    scalePercent: Math.round(scale * 100),
  };
}

/** Why the desktop isn't the size that was asked for. */
export type DesktopProblem = "unsupported" | "notApplied" | "tooLarge";

/** The notice under the toolbar. The picture is always scaled to the pane, so this is about sharpness and shape. */
export function desktopProblemMessage(problem: DesktopProblem): string {
  switch (problem) {
    case "unsupported":
      return "This server can't change the resolution of a running session. The picture is scaled to fit; reconnect to use the new size.";
    case "notApplied":
      return "The server didn't switch to the requested resolution. The picture is scaled to fit; reconnecting may apply it.";
    case "tooLarge":
      return "That resolution is larger than this server allows. The picture is scaled to fit; choose a smaller one.";
  }
}
