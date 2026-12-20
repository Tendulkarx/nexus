/**
 * Building blocks shared by the Settings sections. Preferences
 * (shared/preferences.ts) are saved through updatePreferences(), which
 * validates in main and pushes the result to every window, so open terminals
 * and viewers update immediately.
 */
import * as React from "react";
import { FolderOpenIcon } from "lucide-react";
import { Button, Field, FieldContent, FieldLabel, Input, Switch, Text, toast } from "@renderer/lib/ui";
import { updatePreferences } from "@renderer/lib/preferences";
import { errorMessage } from "@shared/error-message";
import type { PreferencesPatch } from "@shared/preferences";

export function savePreferences(patch: PreferencesPatch) {
  void updatePreferences(patch).catch((err) =>
    toast.error("Couldn't save the setting", { description: errorMessage(err) }),
  );
}

/** One setting: label and hint on the left, its control on the right. */
export function SettingRow({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: React.ReactNode;
  /** Validation message under the hint. */
  error?: string | null;
  children: React.ReactNode;
}) {
  return (
    <Field orientation="horizontal">
      <FieldContent className="flex-1">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {hint && (
          <Text variant="small" color="tertiary">
            {hint}
          </Text>
        )}
        {error && (
          <Text variant="small" role="alert" className="text-destructive select-text">
            {error}
          </Text>
        )}
      </FieldContent>
      <div className="shrink-0">{children}</div>
    </Field>
  );
}

/** A boolean setting that applies as soon as it's flipped. */
export function SettingSwitch({
  id,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />;
}

/**
 * Text/number input that saves on blur or Return, not on every keystroke.
 * `validate` returns a problem to show instead of saving (the field keeps
 * the draft so it can be fixed).
 */
export function CommitInput({
  id,
  value,
  onCommit,
  validate,
  type = "text",
  className,
  placeholder,
  ...rest
}: {
  id: string;
  value: string | number;
  onCommit: (v: string) => void;
  validate?: (v: string) => string | null;
  type?: "text" | "number" | "password";
  className?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  /** id of a <datalist> with suggestions. */
  list?: string;
  onProblem?: (problem: string | null) => void;
}) {
  const { onProblem, ...inputProps } = rest;
  const [draft, setDraft] = React.useState(String(value));
  const [problem, setProblem] = React.useState<string | null>(null);
  React.useEffect(() => setDraft(String(value)), [value]);
  const report = (p: string | null) => {
    setProblem(p);
    onProblem?.(p);
  };
  const commit = () => {
    if (draft === String(value)) return report(null);
    const p = validate?.(draft) ?? null;
    report(p);
    if (!p) onCommit(draft);
  };
  return (
    <Input
      id={id}
      type={type}
      value={draft}
      placeholder={placeholder}
      aria-invalid={problem ? true : undefined}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
      className={className}
      {...inputProps}
    />
  );
}

/** Path input with a Choose… button and a way back to the default (empty). */
export function PathPicker({
  id,
  value,
  placeholder,
  pick,
  onChange,
}: {
  id: string;
  value: string;
  placeholder: string;
  pick: "file" | "folder";
  onChange: (v: string) => void;
}) {
  async function choose() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      properties: pick === "folder" ? ["openDirectory", "createDirectory"] : ["openFile", "showHiddenFiles"],
    });
    const chosen = result.filePaths[0];
    if (!result.canceled && chosen) onChange(chosen);
  }
  return (
    <div className="flex items-center gap-1.5">
      <CommitInput id={id} value={value} placeholder={placeholder} onCommit={onChange} className="w-64" />
      <Button variant="filled" iconOnly aria-label={`Choose ${pick}`} onClick={() => void choose()}>
        <FolderOpenIcon className="size-4" />
      </Button>
      {value && (
        <Button variant="transparent" size="small" onClick={() => onChange("")}>
          Default
        </Button>
      )}
    </div>
  );
}
