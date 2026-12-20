/** Mirrors the shape returned by the main process's `nativeTheme:getInfo` handler. */
export interface NativeThemeInfo {
  shouldUseDarkColors: boolean;
  themeSource: ThemeSource;
}

export type ThemeSource = "system" | "light" | "dark";

/** The title-bar toggle's order: System → Light → Dark → System, so following macOS is always one click away. */
export function nextThemeSource(current: ThemeSource): ThemeSource {
  return current === "system" ? "light" : current === "light" ? "dark" : "system";
}

export const THEME_SOURCE_LABEL: Record<ThemeSource, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

/** Tooltip/label for the toggle: the current mode and what a click switches to. */
export function themeToggleLabel(current: ThemeSource): string {
  const appearance = current === "system" ? "Appearance follows macOS" : `Appearance: ${THEME_SOURCE_LABEL[current]}`;
  return `${appearance}. Click for ${THEME_SOURCE_LABEL[nextThemeSource(current)]}.`;
}
