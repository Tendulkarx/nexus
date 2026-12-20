/**
 * Answers main's interactive sign-in prompts (MFA/OTP codes, a password that
 * isn't saved) while a connect is pending: one dialog per prompt, queued.
 * Mounted inside ConnectionManagerView, which stays mounted in the main
 * window. Cancel (or Esc) sends answers: null, which fails that connect with
 * "Sign-in cancelled" (and connect-store shows no error toast for it).
 */
import * as React from "react";
import { Checkbox, Dialog, Field, Input, Label, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import { errorMessage } from "@shared/error-message";
import type { AuthPromptEvent } from "@shared/ipc-contract";
import {
  authPromptMessage,
  authPromptTitle,
  buildAuthResponse,
  canRememberAnswer,
  enqueuePrompt,
  promptLabel,
  removePrompt,
  type AuthPromptQueue,
} from "./auth-prompts";

function AuthPromptDialog({ prompt, onDone }: { prompt: AuthPromptEvent; onDone: () => void }) {
  const [answers, setAnswers] = React.useState<string[]>(() => prompt.prompts.map(() => ""));
  const [remember, setRemember] = React.useState(false);
  const message = authPromptMessage(prompt);
  const rememberable = canRememberAnswer(prompt);

  function respond(values: string[] | null) {
    onDone();
    ipc.auth
      .respond(buildAuthResponse(prompt, values, remember))
      .catch((err) => toast.error("Couldn't send your answer", { description: errorMessage(err) }));
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) respond(null);
      }}
      title={authPromptTitle(prompt)}
      description={message ? <span className="whitespace-pre-line select-text">{message}</span> : undefined}
      size="small"
      form
      confirmLabel="Continue"
      onConfirm={() => respond(answers)}
      footerAccessory={
        rememberable ? (
          <Label className="cursor-pointer text-xs">
            <Checkbox checked={remember} onCheckedChange={(v) => setRemember(v === true)} />
            Remember password
          </Label>
        ) : undefined
      }
    >
      <div className="flex flex-col px-4 py-2">
        {prompt.prompts.map((p, i) => (
          <Field key={i} label={promptLabel(p.prompt)}>
            <Input
              autoFocus={i === 0}
              type={p.echo ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              value={answers[i] ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                setAnswers((prev) => prev.map((a, k) => (k === i ? value : a)));
              }}
            />
          </Field>
        ))}
      </div>
    </Dialog>
  );
}

export function AuthPromptHost() {
  const [queue, setQueue] = React.useState<AuthPromptQueue>([]);
  React.useEffect(() => ipc.auth.onPrompt((prompt) => setQueue((q) => enqueuePrompt(q, prompt))), []);
  const current = queue[0];
  if (!current) return null;
  return (
    <AuthPromptDialog
      key={current.promptId}
      prompt={current}
      onDone={() => setQueue((q) => removePrompt(q, current.promptId))}
    />
  );
}
