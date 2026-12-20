/**
 * Title-bar appearance button: cycles System → Light → Dark, with a tooltip
 * naming the current mode. Drop-in for app-shell's old SunMoon button.
 */
import * as React from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { Button, Tooltip } from "@renderer/lib/ui";
import { getThemeSource, toggleTheme } from "@renderer/lib/theme-actions";
import { themeToggleLabel, type ThemeSource } from "@renderer/lib/native-theme";

const ICONS: Record<ThemeSource, React.ComponentType<{ className?: string }>> = {
  system: MonitorIcon,
  light: SunIcon,
  dark: MoonIcon,
};

/** The app's theme source, refreshed when the window regains focus (Settings can change it too). */
export function useThemeSource(): [ThemeSource, () => Promise<void>] {
  const [source, setSource] = React.useState<ThemeSource>("system");
  React.useEffect(() => {
    let live = true;
    const refresh = () =>
      void getThemeSource()
        .then((s) => live && setSource(s))
        .catch(() => undefined);
    refresh();
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      media.removeEventListener("change", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const cycle = React.useCallback(async () => setSource(await toggleTheme()), []);
  return [source, cycle];
}

export function ThemeToggleButton({ className }: { className?: string }) {
  const [source, cycle] = useThemeSource();
  const Icon = ICONS[source];
  const label = themeToggleLabel(source);
  return (
    <Tooltip content={label}>
      <Button
        variant="transparent"
        size="small"
        iconOnly
        aria-label={label}
        className={className}
        onClick={() => void cycle()}
      >
        <Icon className="size-3.5" />
      </Button>
    </Tooltip>
  );
}
