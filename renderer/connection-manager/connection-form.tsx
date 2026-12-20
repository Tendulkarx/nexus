/**
 * The New Session / Edit Connection form. State, validation and the saved
 * shape live in form/form-state.ts (tested); the sections in form/sections.tsx.
 * It's a real <form>: Return saves (Save & Connect for a new connection), and
 * missing or malformed fields are flagged inline when you try.
 */
import * as React from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { Button, toast } from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO, Folder } from "@shared/ipc-contract";
import {
  connectionFormReducer,
  formFeatures,
  hasErrors,
  initialFormState,
  toConnectionInput,
  validateConnectionForm,
  visibleErrors,
  type FormMode,
  type FormPatch,
} from "./form/form-state";
import {
  JumpHostSection,
  OrganiseSection,
  ProtocolPicker,
  SerialSection,
  ServerSection,
  SignInSection,
  SshOptionsSection,
  usernamePlaceholder,
} from "./form/sections";

interface ConnectionFormProps {
  editProfile?: ConnectionProfileDTO;
  /** Pre-fill from an existing profile without editing it — always creates a new one, and never carries over the secret. */
  duplicateFrom?: ConnectionProfileDTO;
  folders: Folder[];
  /** `connect` is true when the user chose "Save & Connect" (new profiles only). */
  onSave: (profile: ConnectionProfileDTO, options: { connect: boolean }) => void;
  onCancel: () => void;
}

export function ConnectionForm({ editProfile, duplicateFrom, folders, onSave, onCancel }: ConnectionFormProps) {
  const mode: FormMode = editProfile ? "edit" : duplicateFrom ? "duplicate" : "new";
  const [state, dispatch] = React.useReducer(connectionFormReducer, undefined, () =>
    initialFormState(editProfile ?? duplicateFrom, mode),
  );
  const [showMore, setShowMore] = React.useState(false);
  const [attemptedSave, setAttemptedSave] = React.useState(false);
  const connectAfterSave = React.useRef(false);
  const formRef = React.useRef<HTMLFormElement>(null);

  const { sshBased, isSerial, hasFiles, jumpCapable, supportsX11 } = formFeatures(state.protocol);
  const errors = validateConnectionForm(state);
  const shown = visibleErrors(errors, attemptedSave);
  const set = (patch: FormPatch) => dispatch({ type: "set", patch });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const input = toConnectionInput(state);
      return editProfile
        ? ipc.connections.update({ id: editProfile.id, patch: input })
        : ipc.connections.create({ input });
    },
    onSuccess: (profile) => onSave(profile, { connect: connectAfterSave.current }),
    onError: (err) => toast.error("Couldn't save the connection", { description: errorMessage(err) }),
  });

  function save(connect: boolean) {
    setAttemptedSave(true);
    if (hasErrors(errors)) {
      if (errors.jumpHost || errors.jumpPort || errors.jumpUsername || errors.jumpPrivateKeyPath) setShowMore(true);
      // Once the errors have rendered, put the cursor in the first field that needs fixing.
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    connectAfterSave.current = connect;
    saveMutation.mutate();
  }

  // Return does what the accent button does.
  const primaryConnects = mode !== "edit";

  return (
    <form
      ref={formRef}
      noValidate
      aria-label={mode === "edit" ? "Edit connection" : "New connection"}
      className="flex flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (!saveMutation.isPending) save(primaryConnects);
      }}
    >
      <div className="flex flex-col gap-4 px-4 py-4">
        <ProtocolPicker value={state.protocol} onChange={(protocol) => dispatch({ type: "setProtocol", protocol })} />

        {isSerial ? (
          <SerialSection state={state} set={set} errors={shown} />
        ) : (
          <ServerSection state={state} set={set} errors={shown} />
        )}

        {!isSerial && (
          <SignInSection
            title="Sign in"
            value={state.signIn}
            onChange={(patch) => dispatch({ type: "setSignIn", patch })}
            allowKeyAndAgent={sshBased}
            hasSavedSecret={Boolean(editProfile?.hasSecret)}
            usernamePlaceholder={usernamePlaceholder(state.protocol)}
            passwordHint="Optional. Leave blank to be asked each time."
            errors={{ username: shown.username, privateKeyPath: shown.privateKeyPath }}
          />
        )}

        <button
          type="button"
          aria-expanded={showMore}
          onClick={() => setShowMore((v) => !v)}
          className="flex items-center gap-1.5 rounded-[4px] text-xs font-semibold uppercase tracking-wide text-tertiary hover:text-secondary w-fit"
        >
          <ChevronRightIcon className={cn("size-3.5 transition-transform", showMore && "rotate-90")} />
          More options
          {jumpCapable && state.jumpEnabled && !showMore && (
            <span className="normal-case font-normal">· via {state.jumpHost || "jump host"}</span>
          )}
        </button>

        {showMore && (
          <div className="flex flex-col">
            {jumpCapable && (
              <JumpHostSection
                state={state}
                set={set}
                errors={shown}
                onSignInChange={(patch) => dispatch({ type: "setJumpSignIn", patch })}
                hasSavedSecret={Boolean(editProfile?.jumpHost?.hasSecret)}
              />
            )}
            {sshBased && <SshOptionsSection state={state} set={set} supportsX11={supportsX11} />}
            <OrganiseSection state={state} set={set} folders={folders} hasFiles={hasFiles} />
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-separator">
        <Button variant="transparent" onClick={onCancel}>
          Cancel
        </Button>
        {mode === "edit" ? (
          <Button type="submit" variant="accent" disabled={saveMutation.isPending}>
            {saveMutation.isPending ? "Saving…" : "Save Changes"}
          </Button>
        ) : (
          <>
            <Button variant="filled" onClick={() => save(false)} disabled={saveMutation.isPending}>
              Save
            </Button>
            <Button type="submit" variant="accent" disabled={saveMutation.isPending}>
              {saveMutation.isPending ? "Saving…" : "Save & Connect"}
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
