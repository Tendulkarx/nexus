import * as React from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { FieldGroup, SegmentedControl, toast } from "@renderer/lib/ui";
import { errorMessage } from "@shared/error-message";
import type { ThemeSource } from "@renderer/lib/native-theme";
import { SettingRow } from "./controls";

export function AppearanceSettings() {
  const [source, setSource] = React.useState<ThemeSource>("system");

  React.useEffect(() => {
    window.nexusAPI.nativeTheme
      .getInfo()
      .then((info) => setSource(info.themeSource))
      .catch((err) => toast.error("Couldn't read the appearance setting", { description: errorMessage(err) }));
  }, []);

  async function change(next: ThemeSource) {
    const previous = source;
    setSource(next);
    try {
      await window.nexusAPI.nativeTheme.setThemeSource(next);
    } catch (err) {
      setSource(previous);
      toast.error("Couldn't change the appearance", { description: errorMessage(err) });
    }
  }

  return (
    <FieldGroup>
      <SettingRow id="theme" label="Appearance" hint="Auto follows macOS. Terminals always stay dark.">
        <SegmentedControl
          id="theme"
          aria-label="Appearance"
          value={source}
          onValueChange={(v) => void change(v)}
          options={[
            { value: "system", label: "Auto", icon: MonitorIcon },
            { value: "light", label: "Light", icon: SunIcon },
            { value: "dark", label: "Dark", icon: MoonIcon },
          ]}
        />
      </SettingRow>
    </FieldGroup>
  );
}
