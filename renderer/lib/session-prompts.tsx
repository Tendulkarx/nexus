/**
 * Dialogs that session actions await from plain functions (lib/session-actions.ts,
 * terminal tabs): "Close deploy@web-1?" confirmations with a "Don't ask again"
 * checkbox, and the password prompt a reconnect or duplicate needs when no
 * password is saved. Requests queue in a module store and one
 * <SessionPromptsHost /> per window (AppShell, SessionWindowView) shows them.
 */
import * as React from "react";
import { Button, Checkbox, Dialog, Field, Input, Text } from "./ui";
import { getPreferences, updatePreferences } from "./preferences";
import type { ClosePrompt } from "./close-confirmation";

type Request =
  | { id: number; kind: "confirm"; prompt: ClosePrompt; always: boolean; resolve: (ok: boolean) => void }
  | { id: number; kind: "password"; title: string; resolve: (secret: string | null) => void };

let queue: Request[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function enqueue(request: Request) {
  queue = [...queue, request];
  emit();
}

function finish(id: number) {
  queue = queue.filter((r) => r.id !== id);
  emit();
}

/**
 * Asks before closing something live, unless Settings › Sessions › Confirm before closing live
 * sessions is off. Resolves true to go ahead. Callers decide whether anything is live.
 */
export function confirmLiveClose(prompt: ClosePrompt): Promise<boolean> {
  if (!getPreferences().sessions.confirmCloseLiveSessions) return Promise.resolve(true);
  return new Promise((resolve) => enqueue({ id: nextId++, kind: "confirm", prompt, always: false, resolve }));
}

/** Asks before losing unsaved work. Always asks: no preference turns this off. */
export function confirmDiscard(prompt: ClosePrompt): Promise<boolean> {
  return new Promise((resolve) => enqueue({ id: nextId++, kind: "confirm", prompt, always: true, resolve }));
}

/** Asks for a password; resolves null when cancelled. */
export function promptForPassword(title: string): Promise<string | null> {
  return new Promise((resolve) => enqueue({ id: nextId++, kind: "password", title, resolve }));
}

export function SessionPromptsHost() {
  const request = React.useSyncExternalStore(subscribe, () => queue[0] ?? null);
  if (!request) return null;
  return request.kind === "confirm" ? (
    <ConfirmDialog key={request.id} request={request} />
  ) : (
    <PasswordDialog key={request.id} request={request} />
  );
}

function ConfirmDialog({ request }: { request: Extract<Request, { kind: "confirm" }> }) {
  const [dontAsk, setDontAsk] = React.useState(false);
  const checkboxId = React.useId();

  function answer(ok: boolean) {
    finish(request.id);
    if (ok && dontAsk) {
      void updatePreferences({ sessions: { confirmCloseLiveSessions: false } }).catch(() => {
        // The prompt comes back next time; nothing else depends on it.
      });
    }
    request.resolve(ok);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && answer(false)} title={request.prompt.title} size="small">
      <form
        className="flex flex-col gap-3 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          answer(true);
        }}
      >
        <Text variant="small" color="secondary">
          {request.prompt.description}
        </Text>
        {!request.always && (
          <div className="flex items-center gap-2">
            <Checkbox id={checkboxId} checked={dontAsk} onCheckedChange={(v) => setDontAsk(v === true)} />
            <label htmlFor={checkboxId} className="text-xs text-secondary select-none">
              Don't ask again
            </label>
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="filled" onClick={() => answer(false)} autoFocus={request.always}>
            Cancel
          </Button>
          <Button type="submit" variant="destructive" autoFocus={!request.always}>
            {request.prompt.confirmLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function PasswordDialog({ request }: { request: Extract<Request, { kind: "password" }> }) {
  const [password, setPassword] = React.useState("");

  function answer(secret: string | null) {
    finish(request.id);
    request.resolve(secret);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && answer(null)} title={request.title} size="small">
      <form
        className="flex flex-col gap-3 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (password) answer(password);
        }}
      >
        <Field label="Password">
          <Input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="filled" onClick={() => answer(null)}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={!password}>
            Connect
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
