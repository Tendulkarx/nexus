import { FieldGroup, FieldSet, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import { PREFERENCE_LIMITS, type AppPreferences } from "@shared/preferences";
import { CommitInput, PathPicker, SettingRow, SettingSwitch, savePreferences } from "./controls";
import { rangeProblem } from "./terminal";

export function SessionSettings() {
  const { sessions: s, localShell: l } = usePreferences();
  const set = (patch: Partial<AppPreferences["sessions"]>) => savePreferences({ sessions: patch });
  return (
    <FieldGroup>
      <FieldSet title="Connections">
        <SettingRow id="ssh-opens" label="SSH sessions open on" hint="SFTP and FTP sessions always open on Files.">
          <Select
            value={s.sshOpensOn}
            onValueChange={(v) => set({ sshOpensOn: v as AppPreferences["sessions"]["sshOpensOn"] })}
          >
            <SelectTrigger id="ssh-opens" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="terminal">Terminal</SelectItem>
              <SelectItem value="files">Files</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          id="ssh-keepalive"
          label="Keepalive (seconds)"
          hint="Stops idle SSH sessions being dropped by routers. 0 turns it off. Applies to new connections."
        >
          <CommitInput
            id="ssh-keepalive"
            type="number"
            value={s.keepaliveSeconds}
            min={PREFERENCE_LIMITS.keepaliveSeconds.min}
            max={PREFERENCE_LIMITS.keepaliveSeconds.max}
            validate={rangeProblem(PREFERENCE_LIMITS.keepaliveSeconds)}
            onCommit={(v) => set({ keepaliveSeconds: Number(v) })}
            className="w-20"
          />
        </SettingRow>
      </FieldSet>
      <FieldSet title="Confirmations">
        <SettingRow
          id="confirm-close"
          label="Ask before closing a connected session"
          hint="When you close a tab or window whose session is still connected."
        >
          <SettingSwitch
            id="confirm-close"
            checked={s.confirmCloseLiveSessions}
            onChange={(v) => set({ confirmCloseLiveSessions: v })}
          />
        </SettingRow>
        <SettingRow
          id="confirm-quit"
          label="Ask before quitting with open sessions"
          hint="Also when transfers are still running."
        >
          <SettingSwitch
            id="confirm-quit"
            checked={s.confirmBeforeQuit}
            onChange={(v) => set({ confirmBeforeQuit: v })}
          />
        </SettingRow>
        <SettingRow
          id="multi-warn"
          label="Warn before broadcasting"
          hint="Ask the first time a terminal starts sending its typing to other sessions."
        >
          <SettingSwitch
            id="multi-warn"
            checked={s.warnBeforeMultiExec}
            onChange={(v) => set({ warnBeforeMultiExec: v })}
          />
        </SettingRow>
      </FieldSet>
      <FieldSet title="Local shell">
        <SettingRow id="local-shell" label="Shell" hint="Leave empty for your login shell.">
          <PathPicker
            id="local-shell"
            pick="file"
            value={l.shell}
            placeholder="Login shell ($SHELL)"
            onChange={(v) => savePreferences({ localShell: { shell: v } })}
          />
        </SettingRow>
        <SettingRow id="local-dir" label="Starts in">
          <PathPicker
            id="local-dir"
            pick="folder"
            value={l.startDir}
            placeholder="Home folder"
            onChange={(v) => savePreferences({ localShell: { startDir: v } })}
          />
        </SettingRow>
      </FieldSet>
    </FieldGroup>
  );
}
