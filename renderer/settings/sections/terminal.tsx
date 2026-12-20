import { FieldGroup, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import { PREFERENCE_LIMITS, terminalFontStack, type AppPreferences } from "@shared/preferences";
import { CommitInput, SettingRow, SettingSwitch, savePreferences } from "./controls";

const FONT_SUGGESTIONS = [
  "RobotoMono Nerd Font Mono",
  "JetBrainsMono Nerd Font Mono",
  "MesloLGS Nerd Font Mono",
  "SF Mono",
  "Menlo",
  "Monaco",
  "Fira Code",
];

/** "Must be 9–32" for a number outside its limits, so the field says why it didn't save. */
export function rangeProblem({ min, max }: { min: number; max: number }) {
  return (v: string) => {
    const n = Number(v);
    return v.trim() !== "" && Number.isFinite(n) && n >= min && n <= max ? null : `Must be ${min}–${max}`;
  };
}

export function TerminalSettings() {
  const t = usePreferences().terminal;
  const set = (patch: Partial<AppPreferences["terminal"]>) => savePreferences({ terminal: patch });
  return (
    <FieldGroup>
      <SettingRow
        id="term-font"
        label="Font"
        hint="Nerd Fonts show prompt icons (Starship, powerlevel10k). Falls back to Menlo."
      >
        <CommitInput
          id="term-font"
          list="term-font-list"
          value={t.fontFamily}
          onCommit={(v) => set({ fontFamily: v })}
          className="w-64"
        />
        <datalist id="term-font-list">
          {FONT_SUGGESTIONS.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </SettingRow>
      <SettingRow id="term-size" label="Font size">
        <CommitInput
          id="term-size"
          type="number"
          value={t.fontSize}
          min={PREFERENCE_LIMITS.fontSize.min}
          max={PREFERENCE_LIMITS.fontSize.max}
          validate={rangeProblem(PREFERENCE_LIMITS.fontSize)}
          onCommit={(v) => set({ fontSize: Number(v) })}
          className="w-20"
        />
      </SettingRow>
      <SettingRow id="term-line" label="Line height">
        <CommitInput
          id="term-line"
          type="number"
          step={0.05}
          value={t.lineHeight}
          min={PREFERENCE_LIMITS.lineHeight.min}
          max={PREFERENCE_LIMITS.lineHeight.max}
          validate={rangeProblem(PREFERENCE_LIMITS.lineHeight)}
          onCommit={(v) => set({ lineHeight: Number(v) })}
          className="w-20"
        />
      </SettingRow>
      <div
        className="terminal-surface my-2 rounded-medium px-3 py-2 select-text"
        style={{ fontFamily: terminalFontStack(t.fontFamily), fontSize: t.fontSize, lineHeight: t.lineHeight }}
        aria-label="Font preview"
      >
        <span className="text-support-green">oneil@pve-01</span>
        <span className="text-secondary">:</span>
        <span className="text-accent">~</span>$ ls -la /etc
      </div>
      <SettingRow id="term-cursor" label="Cursor">
        <Select
          value={t.cursorStyle}
          onValueChange={(v) => set({ cursorStyle: v as AppPreferences["terminal"]["cursorStyle"] })}
        >
          <SelectTrigger id="term-cursor" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="block">Block</SelectItem>
            <SelectItem value="bar">Bar</SelectItem>
            <SelectItem value="underline">Underline</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow id="term-blink" label="Blinking cursor">
        <SettingSwitch id="term-blink" checked={t.cursorBlink} onChange={(v) => set({ cursorBlink: v })} />
      </SettingRow>
      <SettingRow id="term-scrollback" label="Scrollback" hint="Lines kept above the screen.">
        <CommitInput
          id="term-scrollback"
          type="number"
          step={1000}
          value={t.scrollback}
          min={PREFERENCE_LIMITS.scrollback.min}
          max={PREFERENCE_LIMITS.scrollback.max}
          validate={rangeProblem(PREFERENCE_LIMITS.scrollback)}
          onCommit={(v) => set({ scrollback: Number(v) })}
          className="w-28"
        />
      </SettingRow>
      <SettingRow id="term-copy" label="Copy on select" hint="Selecting text in a terminal copies it to the clipboard.">
        <SettingSwitch id="term-copy" checked={t.copyOnSelect} onChange={(v) => set({ copyOnSelect: v })} />
      </SettingRow>
    </FieldGroup>
  );
}
