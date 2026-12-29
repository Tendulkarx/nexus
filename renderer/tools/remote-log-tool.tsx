import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { PauseIcon, PlayIcon, SquareIcon, Trash2Icon } from "lucide-react";

import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, toast } from "@renderer/lib/ui";
import { ipc } from "@renderer/lib/ipc";
import type { LogTarget } from "@shared/ipc-contract";
import { appendLogChunk, matchesLogFilter } from "@shared/remote-log";
import { useOpenSessions } from "@renderer/lib/open-sessions-store";
import { EmptyResults, Field, ToolLayout } from "./tool-layout";

const LOCAL = "local";

function HighlightedLine({ line, highlight }: { line: string; highlight: string }) {
  const needle = highlight.trim();
  if (!needle) return <>{line}</>;
  const lower = line.toLocaleLowerCase();
  const needleLower = needle.toLocaleLowerCase();
  const parts: React.ReactNode[] = [];
  let start = 0;
  let index = lower.indexOf(needleLower);
  while (index >= 0) {
    if (index > start) parts.push(line.slice(start, index));
    parts.push(
      <mark key={`${index}-${needle}`} className="rounded-sm bg-support-yellow/35 text-primary">
        {line.slice(index, index + needle.length)}
      </mark>,
    );
    start = index + needle.length;
    index = lower.indexOf(needleLower, start);
  }
  if (start < line.length) parts.push(line.slice(start));
  return <>{parts}</>;
}

export function RemoteLogTool({ isVisible = true }: { isVisible?: boolean }) {
  const { order } = useOpenSessions();
  const sessions = useQuery({
    queryKey: ["sessions-for-log"],
    queryFn: () => ipc.session.list(),
    refetchInterval: isVisible ? 5000 : false,
  });
  const supported = (sessions.data ?? []).filter(
    (session) => order.includes(session.sessionId) && (session.protocol === "ssh" || session.protocol === "sftp"),
  );
  const [targetId, setTargetId] = React.useState(LOCAL);
  const [path, setPath] = React.useState("/var/log/");
  const [filter, setFilter] = React.useState("");
  const [highlight, setHighlight] = React.useState("");
  const [followId, setFollowId] = React.useState<string | null>(null);
  const [paused, setPaused] = React.useState(false);
  const [lines, setLines] = React.useState<string[]>([]);
  const [pending, setPending] = React.useState("");
  const [status, setStatus] = React.useState("Choose a log file.");
  const bufferRef = React.useRef<{ lines: string[]; pending: string }>({ lines: [], pending: "" });
  const followRef = React.useRef<string | null>(null);

  React.useEffect(
    () => () => {
      const id = followRef.current;
      followRef.current = null;
      if (id) void ipc.tools.logCancel({ followId: id }).catch(() => {});
    },
    [],
  );

  React.useEffect(() => {
    const removeData = ipc.tools.onLogData((event) => {
      if (followRef.current !== event.followId) return;
      const next = appendLogChunk(bufferRef.current.lines, bufferRef.current.pending, event.chunk);
      bufferRef.current = next;
      setLines(next.lines);
      setPending(next.pending);
    });
    const removeDone = ipc.tools.onLogDone((event) => {
      if (followRef.current !== event.followId) return;
      followRef.current = null;
      setFollowId(null);
      setPaused(false);
      setStatus(event.error ? `Stopped: ${event.error}` : event.canceled ? "Stopped." : "The log command ended.");
    });
    const removeDisconnected = ipc.session.onDisconnected((event) => {
      if (event.sessionId !== targetId || targetId === LOCAL) return;
      setStatus("Connection disconnected. Reconnect before starting the log again.");
    });
    return () => {
      removeData();
      removeDone();
      removeDisconnected();
    };
  }, [targetId]);

  async function start() {
    if (followRef.current) return;
    const target: LogTarget = targetId === LOCAL ? { kind: "local" } : { kind: "session", sessionId: targetId };
    const id = crypto.randomUUID();
    followRef.current = id;
    setFollowId(id);
    setPaused(false);
    bufferRef.current = { lines: [], pending: "" };
    setLines([]);
    setPending("");
    setStatus("Starting…");
    try {
      const result = await ipc.tools.logStart({ target, path, followId: id });
      if (followRef.current !== id) return;
      setStatus(`Following ${result.path} on ${result.where}`);
    } catch (error) {
      if (followRef.current !== id) return;
      followRef.current = null;
      setFollowId(null);
      const message = error instanceof Error ? error.message : String(error);
      setStatus(message);
      toast.error(message);
    }
  }

  async function cancel() {
    if (!followId) return;
    await ipc.tools.logCancel({ followId });
  }

  async function togglePause() {
    if (!followId) return;
    const next = !paused;
    await ipc.tools.logPause({ followId, paused: next });
    setPaused(next);
  }

  const targetGone =
    targetId !== LOCAL && sessions.data !== undefined && !supported.some((session) => session.sessionId === targetId);
  const filtered = lines.filter((line) => matchesLogFilter(line, filter));

  return (
    <ToolLayout
      title="Remote log"
      description="Follow a text log with a bounded 5,000-line view. SSH/SFTP and this Mac are supported; FTP, RDP, VNC and terminal-only protocols are not."
      status={
        <span className={targetGone || status.startsWith("Stopped:") ? "text-support-red" : undefined}>
          {targetGone ? "That connection has closed. Reconnect, then choose it again." : status}
          {pending ? " · a partial line is buffered" : ""}
        </span>
      }
      form={
        <>
          <Field label="Machine" className="w-56">
            <Select value={targetId} onValueChange={setTargetId} disabled={Boolean(followId)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {supported.map((session) => (
                  <SelectItem key={session.sessionId} value={session.sessionId}>
                    {session.name} ({session.username}@{session.host}) · {session.protocol.toUpperCase()}
                  </SelectItem>
                ))}
                <SelectItem value={LOCAL}>This Mac</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Log path" className="w-72">
            <Input value={path} onChange={(event) => setPath(event.target.value)} disabled={Boolean(followId)} />
          </Field>
          <Button
            type="button"
            variant={followId ? "filled" : "accent"}
            onClick={() => (followId ? void cancel() : void start())}
            disabled={!followId && (targetGone || !path.trim())}
          >
            {followId ? (
              <>
                <SquareIcon className="mr-1 size-3.5" />
                Stop
              </>
            ) : (
              "Follow"
            )}
          </Button>
          <Field label="Filter" className="w-44">
            <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="error, retry…" />
          </Field>
          <Field label="Highlight" className="w-44">
            <Input value={highlight} onChange={(event) => setHighlight(event.target.value)} placeholder="WARN" />
          </Field>
          <Button
            type="button"
            variant="filled"
            iconOnly
            aria-label={paused ? "Resume following" : "Pause following"}
            disabled={!followId}
            onClick={() => void togglePause()}
          >
            {paused ? <PlayIcon className="size-4" /> : <PauseIcon className="size-4" />}
          </Button>
          <Button
            type="button"
            variant="transparent"
            iconOnly
            aria-label="Clear displayed lines"
            onClick={() => {
              bufferRef.current = { lines: [], pending: "" };
              setLines([]);
              setPending("");
            }}
          >
            <Trash2Icon className="size-4" />
          </Button>
        </>
      }
    >
      {filtered.length === 0 ? (
        <EmptyResults>
          {followId ? (paused ? "Paused." : "Waiting for matching log lines…") : "Start following a log to see lines."}
        </EmptyResults>
      ) : (
        <pre
          className="terminal-surface min-h-full overflow-auto px-5 py-3 font-mono text-xs leading-5 text-primary"
          aria-label="Remote log lines"
        >
          {filtered.map((line, index) => (
            <div key={`${index}-${line}`} className="whitespace-pre-wrap break-words">
              <HighlightedLine line={line} highlight={highlight} />
            </div>
          ))}
        </pre>
      )}
    </ToolLayout>
  );
}
