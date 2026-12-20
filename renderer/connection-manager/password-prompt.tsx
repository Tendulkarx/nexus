/**
 * The one "Password for …" prompt, drawn for whichever connect asked first
 * (connect-store.ts requestPassword). Mounted once, in ConnectionManagerView.
 */
import * as React from "react";
import { Dialog, Field, Input } from "@renderer/lib/ui";
import { getConnectState, subscribeConnect, type PasswordRequest } from "./connect-store";

function PasswordDialog({ request }: { request: PasswordRequest }) {
  const [password, setPassword] = React.useState("");
  const { profile } = request;
  const account = profile.username ? `${profile.username}@${profile.host}` : profile.host;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) request.resolve(null);
      }}
      title={`Password for ${profile.name.trim() || profile.host}`}
      description={`Signing in to ${account}. It isn't saved; edit the connection to save one.`}
      size="small"
      form
      confirmLabel="Connect"
      onConfirm={() => request.resolve(password)}
    >
      <div className="px-4 py-3">
        <Field label="Password" className="py-0">
          <Input
            autoFocus
            type="password"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

export function PasswordPromptHost() {
  const { passwordRequests } = React.useSyncExternalStore(subscribeConnect, getConnectState);
  const current = passwordRequests[0];
  // Keyed so a second queued prompt starts with an empty field.
  return current ? <PasswordDialog key={current.id} request={current} /> : null;
}
