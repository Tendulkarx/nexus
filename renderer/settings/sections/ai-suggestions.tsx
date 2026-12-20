/**
 * AI command suggestions. Like every other section, changes apply as soon as
 * they're made: the switch at once, text fields when you leave them or press
 * Return. A bad endpoint is flagged next to the field and not saved.
 */
import * as React from "react";
import { FieldGroup, Text, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { errorMessage } from "@shared/error-message";
import { aiEndpointProblem } from "@shared/ai-endpoint-rules";
import type { AiSuggestConfig, AiSuggestConfigInput } from "@shared/ipc-contract";
import { CommitInput, SettingRow, SettingSwitch } from "./controls";

export function AiSuggestSettings() {
  const [config, setConfig] = React.useState<AiSuggestConfig | null>(null);
  const [endpointProblem, setEndpointProblem] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState<string | null>(null);
  // Remounts the key field after a save so it empties again.
  const [keyField, setKeyField] = React.useState(0);

  React.useEffect(() => {
    ipc.settings
      .getAiSuggestConfig()
      .then(setConfig)
      .catch((err) => toast.error("Couldn't load AI suggestion settings", { description: errorMessage(err) }));
  }, []);

  async function save(patch: Partial<AiSuggestConfigInput>, what: string) {
    if (!config) return;
    try {
      const next = await ipc.settings.setAiSuggestConfig({
        enabled: config.enabled,
        endpoint: config.endpoint,
        model: config.model,
        ...patch,
      });
      setConfig(next);
      setSaved(`${what} saved.`);
    } catch (err) {
      setSaved(null);
      toast.error(`Couldn't save the ${what.toLowerCase()}`, { description: errorMessage(err) });
    }
  }

  const missingEndpoint = Boolean(config?.enabled && !config.endpoint);

  return (
    <FieldGroup>
      <SettingRow
        id="ai-enabled"
        label="Suggest commands"
        hint="Off by default. Sends the command you're typing (and a little recent history) to your own endpoint below, and nowhere else."
        error={missingEndpoint ? "Add an endpoint below for suggestions to work." : null}
      >
        <SettingSwitch
          id="ai-enabled"
          checked={config?.enabled ?? false}
          disabled={!config}
          onChange={(enabled) => void save({ enabled }, "Setting")}
        />
      </SettingRow>
      <SettingRow
        id="ai-endpoint"
        label="Endpoint"
        hint="An OpenAI-compatible chat completions URL. https://, or http:// for a model on this Mac."
        error={endpointProblem}
      >
        <CommitInput
          id="ai-endpoint"
          className="w-72"
          placeholder="https://api.example.com/v1/chat/completions"
          value={config?.endpoint ?? ""}
          validate={aiEndpointProblem}
          onProblem={setEndpointProblem}
          onCommit={(endpoint) => void save({ endpoint: endpoint.trim() }, "Endpoint")}
        />
      </SettingRow>
      <SettingRow id="ai-model" label="Model">
        <CommitInput
          id="ai-model"
          className="w-72"
          placeholder="gpt-4o-mini"
          value={config?.model ?? ""}
          onCommit={(model) => void save({ model: model.trim() }, "Model")}
        />
      </SettingRow>
      <SettingRow
        id="ai-key"
        label="API key"
        hint={config?.hasApiKey ? "A key is stored securely. Type a new one to replace it." : "No key stored yet."}
      >
        <CommitInput
          key={keyField}
          id="ai-key"
          type="password"
          className="w-72"
          placeholder={config?.hasApiKey ? "••••••••" : "sk-…"}
          // Always shows empty: the stored key never comes back to this window.
          value=""
          onCommit={(apiKey) => {
            if (apiKey.trim()) void save({ apiKey: apiKey.trim() }, "API key").then(() => setKeyField((n) => n + 1));
          }}
        />
      </SettingRow>
      <Text variant="small" color="tertiary" aria-live="polite" className="min-h-4 pt-1">
        {saved}
      </Text>
    </FieldGroup>
  );
}
