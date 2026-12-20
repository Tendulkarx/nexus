import * as React from "react";
import { FieldGroup, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { errorMessage } from "@shared/error-message";
import { SettingRow, SettingSwitch } from "./controls";

export function NotificationSettings() {
  const [enabled, setEnabled] = React.useState<boolean | null>(null);

  React.useEffect(() => {
    ipc.settings
      .getNotificationsEnabled()
      .then(setEnabled)
      .catch((err) => toast.error("Couldn't load notification settings", { description: errorMessage(err) }));
  }, []);

  async function toggle(checked: boolean) {
    setEnabled(checked);
    try {
      await ipc.settings.setNotificationsEnabled(checked);
    } catch (err) {
      setEnabled(!checked);
      toast.error("Couldn't save notification settings", { description: errorMessage(err) });
    }
  }

  return (
    <FieldGroup>
      <SettingRow
        id="notifications-enabled"
        label="Native notifications"
        hint="Show a macOS notification for finished transfers and syncs, and unexpected disconnects, while Nexus isn't in front."
      >
        <SettingSwitch
          id="notifications-enabled"
          checked={enabled ?? true}
          disabled={enabled === null}
          onChange={(v) => void toggle(v)}
        />
      </SettingRow>
    </FieldGroup>
  );
}
