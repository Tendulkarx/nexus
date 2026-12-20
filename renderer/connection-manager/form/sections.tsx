/**
 * The parts of the connection form. Each takes the slice of form state it
 * shows plus a dispatch-style onChange; connection-form.tsx lays them out.
 */
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { RadioGroup as RxRadio } from "radix-ui";
import { CheckIcon, FolderOpenIcon, KeyRoundIcon, RefreshCwIcon } from "lucide-react";
import {
  Button,
  Checkbox,
  Field,
  FieldSet,
  Input,
  Label,
  ProtocolIcon,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  focusRing,
} from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { ipc } from "@renderer/lib/ipc";
import type { AuthType, Folder, Protocol } from "@shared/ipc-contract";
import { PROTOCOLS, defaultPort } from "@shared/protocols";
import {
  NO_FOLDER,
  type ConnectionFormErrors,
  type ConnectionFormState,
  type FormPatch,
  type SignInState,
} from "./form-state";

// ── Protocol picker ─────────────────────────────────────────────────────────

export function ProtocolPicker({ value, onChange }: { value: Protocol; onChange: (p: Protocol) => void }) {
  return (
    <RxRadio.Root
      aria-label="Protocol"
      value={value}
      onValueChange={(v) => onChange(v as Protocol)}
      className="grid grid-cols-4 gap-2"
    >
      {PROTOCOLS.map(({ value: v, label, hint }) => {
        const selected = value === v;
        return (
          <RxRadio.Item
            key={v}
            value={v}
            className={cn(
              "flex items-start gap-2.5 rounded-card border p-2.5 text-left transition-colors",
              focusRing,
              selected ? "border-accent bg-accent/10" : "border-separator hover:bg-control-subtle",
            )}
          >
            <ProtocolIcon protocol={v} className={cn("mt-0.5 size-4", selected ? "text-accent" : "text-secondary")} />
            <span className="flex flex-col min-w-0">
              <span className="text-sm font-medium text-primary">{label}</span>
              <span className="text-xs text-secondary">{hint}</span>
            </span>
          </RxRadio.Item>
        );
      })}
    </RxRadio.Root>
  );
}

// ── Server / serial port ────────────────────────────────────────────────────

type SetForm = (patch: FormPatch) => void;

interface SectionProps {
  state: ConnectionFormState;
  set: SetForm;
  errors: ConnectionFormErrors;
}

export function ServerSection({ state, set, errors }: SectionProps) {
  return (
    <FieldSet title="Server">
      <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-2 py-2">
        <Field label="Host" className="py-0" error={errors.host}>
          <Input
            autoFocus
            placeholder="10.0.10.11 or server.example.com"
            spellCheck={false}
            autoCapitalize="off"
            value={state.host}
            aria-invalid={Boolean(errors.host)}
            onChange={(e) => set({ host: e.target.value })}
          />
        </Field>
        <Field label="Port" className="py-0" error={errors.port}>
          <Input
            inputMode="numeric"
            placeholder={String(defaultPort(state.protocol))}
            value={state.port}
            aria-invalid={Boolean(errors.port)}
            onChange={(e) => set({ port: e.target.value })}
          />
        </Field>
      </div>
      <Field label="Name" description="Optional. Defaults to the host." orientation="horizontal">
        <Input
          placeholder={state.host.trim() || "My Server"}
          value={state.name}
          onChange={(e) => set({ name: e.target.value })}
        />
      </Field>
    </FieldSet>
  );
}

/** Common serial speeds; 115200 suits most dev boards, 9600 most network-gear consoles. */
const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

export function SerialSection({ state, set, errors }: SectionProps) {
  const serialPortsQuery = useQuery({ queryKey: ["serial-ports"], queryFn: () => ipc.session.serialPorts() });
  // Keep a saved device listed even while it's unplugged.
  const devices = [...new Set([...(state.host ? [state.host] : []), ...(serialPortsQuery.data ?? [])])];
  return (
    <FieldSet title="Port">
      <Field
        label="Device"
        description="Plug the adapter in first. Its name usually has usbserial in it."
        orientation="horizontal"
        error={errors.host}
      >
        <div className="flex items-center gap-2 w-full">
          <Select value={state.host || undefined} onValueChange={(host) => set({ host })}>
            <SelectTrigger className="flex-1 min-w-0" aria-invalid={Boolean(errors.host)}>
              <SelectValue
                placeholder={serialPortsQuery.data?.length === 0 ? "No serial devices found" : "Choose a device"}
              />
            </SelectTrigger>
            <SelectContent>
              {devices.map((device) => (
                <SelectItem key={device} value={device}>
                  {device.replace(/^\/dev\//, "")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="filled"
            size="medium"
            iconOnly
            onClick={() => void serialPortsQuery.refetch()}
            aria-label="Look for devices again"
          >
            <RefreshCwIcon className={cn("size-4", serialPortsQuery.isFetching && "animate-spin")} />
          </Button>
        </div>
      </Field>
      <Field label="Speed" description="Baud rate, 8 data bits, no parity, 1 stop bit." orientation="horizontal">
        <Select value={state.port} onValueChange={(port) => set({ port })}>
          <SelectTrigger className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {BAUD_RATES.map((rate) => (
              <SelectItem key={rate} value={String(rate)}>
                {rate}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Name" description="Optional. Defaults to the device." orientation="horizontal">
        <Input
          placeholder={state.host.replace(/^\/dev\/cu\./, "") || "Switch console"}
          value={state.name}
          onChange={(e) => set({ name: e.target.value })}
        />
      </Field>
    </FieldSet>
  );
}

// ── Sign in (main profile and jump host) ────────────────────────────────────

const METHOD_OPTIONS: { value: AuthType; label: string }[] = [
  { value: "password", label: "Password" },
  { value: "key", label: "Private key" },
  { value: "agent", label: "SSH agent" },
];

/** A key-file path field with a Browse button. */
function KeyFileField({
  value,
  onChange,
  label,
  invalid,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  invalid: boolean;
}) {
  async function pick() {
    const result = await window.nexusAPI.dialog.showOpenDialog({
      title: `Select ${label}`,
      properties: ["openFile", "showHiddenFiles"],
    });
    const path = result.filePaths[0];
    if (!result.canceled && path) onChange(path);
  }
  return (
    <div className="flex items-center gap-2 w-full">
      <Input
        placeholder="~/.ssh/id_ed25519"
        spellCheck={false}
        value={value}
        aria-invalid={invalid}
        onChange={(e) => onChange(e.target.value)}
        className="flex-1 min-w-0"
      />
      <Button
        variant="filled"
        size="medium"
        iconOnly
        onClick={() => void pick()}
        aria-label={`Browse for ${label.toLowerCase()}`}
      >
        <FolderOpenIcon className="size-4" />
      </Button>
    </div>
  );
}

interface SignInSectionProps {
  title: string;
  value: SignInState;
  onChange: (patch: Partial<SignInState>) => void;
  /** SSH-based: offer key and agent sign-in. Otherwise only a password. */
  allowKeyAndAgent: boolean;
  /** A password or passphrase is already saved for this. */
  hasSavedSecret: boolean;
  usernamePlaceholder: string;
  /** Shown under an empty password when nothing is saved. */
  passwordHint: string;
  errors: { username?: string; privateKeyPath?: string };
  /** Prefix for accessible names ("Jump host"), so the two sections' fields are told apart. */
  namePrefix?: string;
  children?: React.ReactNode;
}

/** Username, sign-in method and its secret. Used for both the connection and its jump host. */
export function SignInSection({
  title,
  value,
  onChange,
  allowKeyAndAgent,
  hasSavedSecret,
  usernamePlaceholder,
  passwordHint,
  errors,
  namePrefix,
  children,
}: SignInSectionProps) {
  const method: AuthType = allowKeyAndAgent ? value.authType : "password";
  const prefix = namePrefix ? `${namePrefix} ` : "";
  return (
    <FieldSet title={title}>
      {children}
      <Field label="Username" orientation="horizontal" error={errors.username}>
        <Input
          placeholder={usernamePlaceholder}
          spellCheck={false}
          autoCapitalize="off"
          value={value.username}
          aria-invalid={Boolean(errors.username)}
          onChange={(e) => onChange({ username: e.target.value })}
        />
      </Field>
      {allowKeyAndAgent && (
        <Field label="Method" orientation="horizontal">
          <SegmentedControl
            aria-label={`${prefix}Sign-in method`}
            value={method}
            onValueChange={(authType) => onChange({ authType })}
            options={METHOD_OPTIONS}
          />
        </Field>
      )}
      {method === "password" && (
        <Field
          label={hasSavedSecret ? "New password" : "Password"}
          description={hasSavedSecret ? "Leave blank to keep the saved one." : passwordHint}
          orientation="horizontal"
        >
          <Input
            type="password"
            autoComplete="off"
            placeholder={hasSavedSecret ? "••••••••" : ""}
            value={value.secret}
            onChange={(e) => onChange({ secret: e.target.value })}
          />
        </Field>
      )}
      {method === "key" && (
        <>
          <Field label="Key file" orientation="horizontal" error={errors.privateKeyPath}>
            <KeyFileField
              label={`${prefix}Private key file`.replace(/^./, (c) => c.toUpperCase())}
              value={value.privateKeyPath}
              invalid={Boolean(errors.privateKeyPath)}
              onChange={(privateKeyPath) => onChange({ privateKeyPath })}
            />
          </Field>
          <Field
            label="Passphrase"
            description={hasSavedSecret ? "Leave blank to keep the saved one." : "Optional."}
            orientation="horizontal"
          >
            <Input
              type="password"
              autoComplete="off"
              placeholder={hasSavedSecret ? "••••••••" : ""}
              value={value.secret}
              onChange={(e) => onChange({ secret: e.target.value })}
            />
          </Field>
        </>
      )}
      {method === "agent" && (
        <p className="flex items-start gap-2 py-2 pl-[8.5rem] text-xs text-secondary">
          <KeyRoundIcon className="mt-px size-3.5 shrink-0 text-tertiary" aria-hidden="true" />
          Uses your SSH agent or the 1Password SSH agent. Nothing secret is saved in Nexus.
        </p>
      )}
    </FieldSet>
  );
}

/** Username placeholder per protocol, for the main sign-in section. */
export function usernamePlaceholder(protocol: Protocol): string {
  switch (protocol) {
    case "rdp":
      return "administrator";
    case "vnc":
      return "Only for macOS Screen Sharing";
    case "telnet":
      return "Optional. Typed in at the login prompt";
    default:
      return "root";
  }
}

// ── Jump host ──────────────────────────────────────────────────────────────

interface JumpHostSectionProps extends SectionProps {
  onSignInChange: (patch: Partial<SignInState>) => void;
  hasSavedSecret: boolean;
}

export function JumpHostSection({ state, set, errors, onSignInChange, hasSavedSecret }: JumpHostSectionProps) {
  const toggle = (
    <Field orientation="horizontal">
      <Label className="cursor-pointer text-primary">
        <Checkbox checked={state.jumpEnabled} onCheckedChange={(v) => set({ jumpEnabled: v === true })} />
        Connect through a jump host (bastion)
      </Label>
    </Field>
  );
  if (!state.jumpEnabled) return <FieldSet title="Jump host">{toggle}</FieldSet>;
  return (
    <SignInSection
      title="Jump host"
      namePrefix="Jump host"
      value={state.jumpSignIn}
      onChange={onSignInChange}
      allowKeyAndAgent
      hasSavedSecret={hasSavedSecret}
      usernamePlaceholder="admin"
      passwordHint="Optional."
      errors={{ username: errors.jumpUsername, privateKeyPath: errors.jumpPrivateKeyPath }}
    >
      {toggle}
      <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-2 py-2">
        <Field label="Host" className="py-0" error={errors.jumpHost}>
          <Input
            placeholder="bastion.example.com"
            aria-label="Jump host address"
            spellCheck={false}
            value={state.jumpHost}
            aria-invalid={Boolean(errors.jumpHost)}
            onChange={(e) => set({ jumpHost: e.target.value })}
          />
        </Field>
        <Field label="Port" className="py-0" error={errors.jumpPort}>
          <Input
            inputMode="numeric"
            placeholder="22"
            aria-label="Jump host port"
            value={state.jumpPort}
            aria-invalid={Boolean(errors.jumpPort)}
            onChange={(e) => set({ jumpPort: e.target.value })}
          />
        </Field>
      </div>
    </SignInSection>
  );
}

// ── SSH options ─────────────────────────────────────────────────────────────

export function SshOptionsSection({
  state,
  set,
  supportsX11,
}: Omit<SectionProps, "errors"> & { supportsX11: boolean }) {
  const x11Query = useQuery({
    queryKey: ["x11-status"],
    queryFn: () => ipc.session.x11Status(),
    enabled: supportsX11 && state.x11Forward,
  });
  return (
    <FieldSet title="SSH">
      <Field orientation="horizontal">
        <Label className="cursor-pointer text-primary">
          <Checkbox checked={state.agentForward} onCheckedChange={(v) => set({ agentForward: v === true })} />
          Forward local SSH agent
        </Label>
      </Field>
      {supportsX11 && (
        <Field orientation="horizontal">
          <div className="flex flex-col gap-1">
            <Label className="cursor-pointer text-primary">
              <Checkbox checked={state.x11Forward} onCheckedChange={(v) => set({ x11Forward: v === true })} />
              X11 forwarding: open remote GUI apps on this Mac
            </Label>
            {state.x11Forward && x11Query.data && !x11Query.data.xquartzInstalled && (
              <p className="pl-6 text-xs text-secondary">
                Needs XQuartz, which isn&apos;t installed. Get it from xquartz.org or run{" "}
                <code className="font-mono">brew install --cask xquartz</code>, then log out and back in.
              </p>
            )}
            {state.x11Forward && x11Query.data?.xquartzInstalled && !x11Query.data.display && (
              <p className="pl-6 text-xs text-secondary">
                XQuartz is installed but not set up yet. Log out and back in once so it can register its display.
              </p>
            )}
          </div>
        </Field>
      )}
      <Field
        label="On connect"
        description="Typed into each new terminal automatically. One command per line."
        orientation="horizontal"
      >
        <Textarea
          mono
          rows={3}
          spellCheck={false}
          placeholder={"cd /var/www\ngit status"}
          value={state.onConnectCommand}
          onChange={(e) => set({ onConnectCommand: e.target.value })}
        />
      </Field>
    </FieldSet>
  );
}

// ── Organise ────────────────────────────────────────────────────────────────

/** Profile colours. Stored on the profile as hex, so they're data rather than theme tokens. */
const COLOR_SWATCHES = [
  { hex: "#ef4444", name: "Red" },
  { hex: "#f97316", name: "Orange" },
  { hex: "#eab308", name: "Yellow" },
  { hex: "#22c55e", name: "Green" },
  { hex: "#06b6d4", name: "Cyan" },
  { hex: "#3b82f6", name: "Blue" },
  { hex: "#a855f7", name: "Purple" },
  { hex: "#ec4899", name: "Pink" },
];

export function ColorSwatchPicker({ value, onChange }: { value: string | null; onChange: (c: string | null) => void }) {
  const swatchClass = (selected: boolean) =>
    cn(
      "size-5 rounded-full flex items-center justify-center transition-shadow",
      focusRing,
      selected && "ring-2 ring-accent ring-offset-1 ring-offset-bg",
    );
  return (
    <div role="radiogroup" aria-label="Color" className="flex items-center gap-1.5">
      <button
        type="button"
        role="radio"
        aria-checked={value === null}
        aria-label="No color"
        onClick={() => onChange(null)}
        className={cn(swatchClass(value === null), "border border-separator")}
      />
      {COLOR_SWATCHES.map(({ hex, name }) => (
        <button
          key={hex}
          type="button"
          role="radio"
          aria-checked={value === hex}
          aria-label={name}
          onClick={() => onChange(hex)}
          className={swatchClass(value === hex)}
          style={{ backgroundColor: hex }}
        >
          {value === hex && <CheckIcon className="size-3 text-white" strokeWidth={2.5} />}
        </button>
      ))}
    </div>
  );
}

export function OrganiseSection({
  state,
  set,
  folders,
  hasFiles,
}: Omit<SectionProps, "errors"> & { folders: Folder[]; hasFiles: boolean }) {
  return (
    <FieldSet title="Organise">
      {folders.length > 0 && (
        <Field label="Folder" orientation="horizontal">
          <Select value={state.folderId} onValueChange={(folderId) => set({ folderId })}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_FOLDER}>None</SelectItem>
              {folders.map((f) => (
                <SelectItem key={f.id} value={f.id}>
                  {f.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      {hasFiles && (
        <Field label="Start folder" orientation="horizontal">
          <Input
            placeholder="/home/user"
            spellCheck={false}
            value={state.defaultRemotePath}
            onChange={(e) => set({ defaultRemotePath: e.target.value })}
          />
        </Field>
      )}
      <Field label="Tags" description="Comma-separated" orientation="horizontal">
        <Input placeholder="production, web" value={state.tags} onChange={(e) => set({ tags: e.target.value })} />
      </Field>
      <Field label="Color" orientation="horizontal">
        <ColorSwatchPicker value={state.color} onChange={(color) => set({ color })} />
      </Field>
    </FieldSet>
  );
}
