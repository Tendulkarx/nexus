import * as React from "react";
import { PlusIcon, TrashIcon, RotateCcwIcon } from "lucide-react";
import { Button, FieldGroup, Input, Text } from "@renderer/lib/ui";
import { usePreferences } from "@renderer/lib/preferences";
import { DEFAULT_HIGHLIGHT_RULES, isUsablePattern, PREFERENCE_LIMITS, type HighlightRule } from "@shared/preferences";
import { compileRules, findHighlights } from "@renderer/workspace/terminal/highlighter";
import { SettingRow, SettingSwitch, savePreferences } from "./controls";

const HIGHLIGHT_SAMPLE = "nginx: [warn] conflicting server name on 10.0.10.11:443\nsshd: Connection refused, then OK";

/** The sample text with the rules applied, the way a terminal shows it. */
function HighlightPreview({ rules }: { rules: HighlightRule[] }) {
  const compiled = compileRules(rules);
  return (
    <div
      className="terminal-surface my-2 rounded-medium px-3 py-2 font-mono text-xs leading-5 select-text"
      aria-label="Highlight preview"
    >
      {HIGHLIGHT_SAMPLE.split("\n").map((line, i) => {
        // Later rules win where matches overlap, as in the terminal.
        const colors: (string | undefined)[] = [];
        for (const m of findHighlights(line, compiled)) for (let k = m.start; k < m.end; k++) colors[k] = m.color;
        const spans: { text: string; color?: string }[] = [];
        [...line].forEach((ch, k) => {
          const last = spans[spans.length - 1];
          if (last && last.color === colors[k]) last.text += ch;
          else spans.push({ text: ch, color: colors[k] });
        });
        return (
          <div key={i} className="text-primary">
            {spans.map((sp, k) => (
              <span key={k} style={sp.color ? { color: sp.color } : undefined}>
                {sp.text}
              </span>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function HighlightRuleRow({
  index,
  rule,
  onChange,
  onRemove,
}: {
  index: number;
  rule: HighlightRule;
  onChange: (rule: HighlightRule) => void;
  onRemove: () => void;
}) {
  const [pattern, setPattern] = React.useState(rule.pattern);
  React.useEffect(() => setPattern(rule.pattern), [rule.pattern]);
  const valid = isUsablePattern(pattern);
  const commit = () => {
    if (valid && pattern !== rule.pattern) onChange({ ...rule, pattern });
  };
  return (
    <div className="flex items-center gap-2 py-1.5">
      <input
        type="color"
        value={rule.color}
        onChange={(e) => onChange({ ...rule, color: e.target.value })}
        aria-label={`Colour for rule ${index + 1}`}
        className="size-7 shrink-0 cursor-pointer rounded border border-separator bg-transparent p-0.5"
      />
      <Input
        value={pattern}
        onChange={(e) => setPattern(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        aria-label={`Pattern for rule ${index + 1}`}
        aria-invalid={!valid}
        className="flex-1 min-w-0 font-mono text-xs"
      />
      <Button variant="transparent" size="small" iconOnly onClick={onRemove} aria-label={`Remove rule ${index + 1}`}>
        <TrashIcon className="size-3.5 text-secondary" />
      </Button>
    </div>
  );
}

export function HighlightSettings() {
  const h = usePreferences().highlight;
  const setRules = (rules: HighlightRule[]) => savePreferences({ highlight: { rules } });
  return (
    <FieldGroup>
      <SettingRow
        id="hl-enabled"
        label="Highlight terminal output"
        hint="Colours matching words as they appear. Full-screen apps like vim and htop are left alone."
      >
        <SettingSwitch
          id="hl-enabled"
          checked={h.enabled}
          onChange={(v) => savePreferences({ highlight: { enabled: v } })}
        />
      </SettingRow>
      <HighlightPreview rules={h.enabled ? h.rules : []} />
      <div className="flex flex-col">
        <Text variant="small" color="tertiary">
          Each pattern is a regular expression, matched without regard to case. \b marks a word boundary. Later rules
          win where two overlap.
        </Text>
        {h.rules.map((rule, i) => (
          <HighlightRuleRow
            key={i}
            index={i}
            rule={rule}
            onChange={(next) => setRules(h.rules.map((r, k) => (k === i ? next : r)))}
            onRemove={() => setRules(h.rules.filter((_, k) => k !== i))}
          />
        ))}
        <div className="flex items-center gap-2 pt-2">
          <Button
            variant="filled"
            size="small"
            disabled={h.rules.length >= PREFERENCE_LIMITS.highlightRules}
            onClick={() => setRules([...h.rules, { pattern: "\\bchangeme\\b", color: "#bd93f9" }])}
          >
            <PlusIcon className="size-3.5 mr-1" />
            Add rule
          </Button>
          <Button variant="transparent" size="small" onClick={() => setRules(DEFAULT_HIGHLIGHT_RULES)}>
            <RotateCcwIcon className="size-3.5 mr-1" />
            Restore defaults
          </Button>
        </div>
      </div>
    </FieldGroup>
  );
}
