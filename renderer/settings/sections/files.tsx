import { FieldGroup } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import { PathPicker, SettingRow, SettingSwitch, savePreferences } from "./controls";

export function FileSettings() {
  const f = usePreferences().files;
  return (
    <FieldGroup>
      <SettingRow
        id="download-dir"
        label="Downloads go to"
        hint="Used by the Files sidebar, which has no local pane to drop into."
      >
        <PathPicker
          id="download-dir"
          pick="folder"
          value={f.downloadDir}
          placeholder="~/Downloads"
          onChange={(v) => savePreferences({ files: { downloadDir: v } })}
        />
      </SettingRow>
      <SettingRow
        id="show-hidden"
        label="Show hidden files"
        hint="Files and folders whose names start with a dot. ⇧⌘. toggles this in a file pane."
      >
        <SettingSwitch
          id="show-hidden"
          checked={f.showHiddenFiles}
          onChange={(v) => savePreferences({ files: { showHiddenFiles: v } })}
        />
      </SettingRow>
    </FieldGroup>
  );
}
