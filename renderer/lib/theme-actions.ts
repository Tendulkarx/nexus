import { nextThemeSource, type ThemeSource } from "./native-theme";

/**
 * Steps the app's appearance System → Light → Dark → System and returns the
 * new source. Once it's back on System the app follows macOS again (the old
 * toggle only flipped Light/Dark, so a single use stopped that for good).
 */
export async function toggleTheme(): Promise<ThemeSource> {
  const info = await window.nexusAPI.nativeTheme.getInfo();
  const next = nextThemeSource(info.themeSource);
  await window.nexusAPI.nativeTheme.setThemeSource(next);
  return next;
}

export async function getThemeSource(): Promise<ThemeSource> {
  return (await window.nexusAPI.nativeTheme.getInfo()).themeSource;
}
