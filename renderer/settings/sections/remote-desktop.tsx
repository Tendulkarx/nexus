import { FieldGroup } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import type { AppPreferences } from "@shared/preferences";
import { SettingRow, SettingSwitch, savePreferences } from "./controls";

export function RemoteDesktopSettings() {
  const r = usePreferences().remoteDesktop;
  const set = (patch: Partial<AppPreferences["remoteDesktop"]>) => savePreferences({ remoteDesktop: patch });
  return (
    <FieldGroup>
      <SettingRow
        id="vnc-fit"
        label="Fit to window"
        hint="VNC viewers start scaled to fit. Toggle per viewer from its toolbar."
      >
        <SettingSwitch id="vnc-fit" checked={r.vncFitToWindow} onChange={(v) => set({ vncFitToWindow: v })} />
      </SettingRow>
      <SettingRow id="vnc-view" label="Start in view-only mode" hint="Watch without sending your keyboard and mouse.">
        <SettingSwitch id="vnc-view" checked={r.vncViewOnly} onChange={(v) => set({ vncViewOnly: v })} />
      </SettingRow>
      <SettingRow
        id="vnc-clip"
        label="Share clipboard"
        hint="Copy remote text to this Mac, and allow Send clipboard. Off keeps the clipboards separate."
      >
        <SettingSwitch id="vnc-clip" checked={r.vncShareClipboard} onChange={(v) => set({ vncShareClipboard: v })} />
      </SettingRow>
    </FieldGroup>
  );
}
