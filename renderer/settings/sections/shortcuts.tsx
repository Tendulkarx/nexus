import * as React from "react";
import { RotateCcwIcon } from "lucide-react";
import { Button, FieldGroup, Text, focusRing } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import {
  acceleratorFromEvent,
  conflictingActions,
  DEFAULT_SHORTCUTS,
  formatAccelerator,
  isValidAccelerator,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
} from "@shared/shortcuts";
import { cn } from "@renderer/lib/cn";
import { savePreferences } from "./controls";

/** A shortcut button: click it, then press the new key combination (Esc cancels, Delete clears). */
function ShortcutRecorder({
  action,
  label,
  value,
  conflict,
}: {
  action: ShortcutAction;
  label: string;
  value: string;
  conflict: boolean;
}) {
  const [recording, setRecording] = React.useState(false);
  const [hint, setHint] = React.useState<string | null>(null);

  function onKeyDown(e: React.KeyboardEvent) {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      setRecording(false);
      setHint(null);
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      savePreferences({ shortcuts: { [action]: "" } });
      setRecording(false);
      setHint(null);
      return;
    }
    const accelerator = acceleratorFromEvent(e.nativeEvent);
    if (!accelerator) return; // still holding modifiers
    if (!isValidAccelerator(accelerator)) {
      setHint("Include ⌘, ⌃ or ⌥ so it doesn't get in the way of typing.");
      return;
    }
    savePreferences({ shortcuts: { [action]: accelerator } });
    setRecording(false);
    setHint(null);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        aria-label={`Shortcut for ${label}`}
        aria-pressed={recording}
        onClick={() => setRecording((r) => !r)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setRecording(false);
          setHint(null);
        }}
        className={cn(
          "min-w-24 rounded-medium border px-2 py-1 font-sans text-xs transition-colors",
          focusRing,
          recording
            ? "border-accent bg-accent/10 text-accent"
            : conflict
              ? "border-support-red text-destructive"
              : "border-separator text-primary hover:bg-control-subtle",
        )}
      >
        {recording ? "Press keys…" : value ? formatAccelerator(value) : "None"}
      </button>
      {hint && (
        <Text variant="small" color="tertiary">
          {hint}
        </Text>
      )}
    </div>
  );
}

export function ShortcutSettings() {
  const shortcuts = usePreferences().shortcuts;
  const conflicts = conflictingActions(shortcuts);
  return (
    <FieldGroup>
      <Text variant="small" color="tertiary">
        Click a shortcut, then press the new keys. Esc cancels; Delete removes the shortcut.
      </Text>
      <table className="w-full text-sm">
        <tbody>
          {SHORTCUT_ACTIONS.map(({ id, label }) => (
            <tr key={id} className="border-b border-separator last:border-b-0">
              <td className="py-2 text-primary">
                {label}
                {conflicts.has(id) && (
                  <Text variant="small" className="block text-destructive">
                    Same as another shortcut
                  </Text>
                )}
              </td>
              <td className="py-2 text-right">
                <ShortcutRecorder action={id} label={label} value={shortcuts[id]} conflict={conflicts.has(id)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div>
        <Button variant="transparent" size="small" onClick={() => savePreferences({ shortcuts: DEFAULT_SHORTCUTS })}>
          <RotateCcwIcon className="size-3.5 mr-1" />
          Restore defaults
        </Button>
      </div>
    </FieldGroup>
  );
}
