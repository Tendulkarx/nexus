import * as React from "react";
import { Input, Button, Select, SelectTrigger, SelectValue, SelectContent, SelectItem, Text } from "@renderer/lib/ui";
import { ZapIcon, Loader2Icon } from "lucide-react";
import type { Protocol, SessionInfo } from "@shared/ipc-contract";
import { QUICK_CONNECT_PROTOCOLS, defaultPort, protocolLabel } from "@shared/protocols";
import { useConnect } from "./use-connect";
import { quickConnectProblem, splitHostInput, toQuickConnectInput } from "./quick-connect";

interface QuickConnectBarProps {
  /** Called after the session opened (the shared connect flow has already added its tab). */
  onConnect?: (sessionInfo: SessionInfo) => void;
}

export function QuickConnectBar({ onConnect }: QuickConnectBarProps) {
  const { connectInline } = useConnect();
  const [protocol, setProtocol] = React.useState<Protocol>("sftp");
  const [host, setHost] = React.useState("");
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [port, setPort] = React.useState(String(defaultPort("sftp")));
  const [isConnecting, setIsConnecting] = React.useState(false);

  const draft = { protocol, host, port, username };
  const problem = quickConnectProblem(draft);

  function changeProtocol(next: Protocol) {
    setProtocol(next);
    setPort(String(defaultPort(next)));
  }

  /** "deploy@web-1:2222" typed into the host field fills in the other fields. */
  function onHostBlur() {
    const parts = splitHostInput(host);
    if (parts.username && !username) setUsername(parts.username);
    if (parts.port) setPort(parts.port);
    if (parts.username || parts.port) setHost(parts.host);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (problem || isConnecting) return;
    setIsConnecting(true);
    try {
      const info = await connectInline(toQuickConnectInput(draft), password);
      if (info) {
        setPassword("");
        onConnect?.(info);
      }
    } finally {
      setIsConnecting(false);
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      aria-label="Quick Connect"
      className="flex items-center gap-2 px-4 py-2 border-b border-separator bg-chrome overflow-x-auto"
    >
      <ZapIcon className="size-3.5 text-accent shrink-0" aria-hidden="true" />
      <Text variant="small" color="secondary" className="shrink-0">
        Quick Connect
      </Text>

      <Select value={protocol} onValueChange={(v) => changeProtocol(v as Protocol)}>
        <SelectTrigger variant="filled" size="small" className="w-[80px] shrink-0" aria-label="Protocol">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {QUICK_CONNECT_PROTOCOLS.map((p) => (
            <SelectItem key={p} value={p}>
              {protocolLabel(p)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Input
        size="small"
        variant="filled"
        placeholder="hostname"
        aria-label="Host"
        value={host}
        onChange={(e) => setHost(e.target.value)}
        onBlur={onHostBlur}
        className="flex-1 min-w-24"
      />
      <Input
        size="small"
        variant="filled"
        placeholder="port"
        aria-label="Port"
        inputMode="numeric"
        value={port}
        onChange={(e) => setPort(e.target.value)}
        aria-invalid={problem?.startsWith("Port") || undefined}
        className="w-16 shrink-0"
      />
      <Input
        size="small"
        variant="filled"
        placeholder={protocol === "telnet" ? "username (optional)" : "username"}
        aria-label="Username"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        className="w-28 shrink-0"
      />
      <Input
        size="small"
        variant="filled"
        type="password"
        placeholder="password"
        aria-label="Password"
        autoComplete="off"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="w-28 shrink-0"
      />

      <Button
        type="submit"
        variant="accent"
        size="small"
        disabled={isConnecting || problem !== null}
        title={problem ?? undefined}
        className="shrink-0 min-w-16"
      >
        {isConnecting ? <Loader2Icon className="size-3.5 animate-spin" aria-label="Connecting" /> : "Connect"}
      </Button>
    </form>
  );
}
