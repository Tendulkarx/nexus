import * as React from "react";
import { CalendarClockIcon, XIcon } from "lucide-react";
import {
  Button,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Text,
  toast,
} from "@renderer/lib/ui";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO, TransferDirection, TransferSchedule } from "@shared/ipc-contract";
import { ipc } from "@renderer/lib/ipc";
import { EmptyResults } from "@renderer/tools/tool-layout";

const FILE_PROTOCOLS = new Set(["ssh", "sftp", "ftp", "ftps"]);

function localDateTime(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function nextHour(): string {
  return localDateTime(new Date(Date.now() + 60 * 60 * 1000));
}

export function ScheduledTransfers() {
  const [profiles, setProfiles] = React.useState<ConnectionProfileDTO[]>([]);
  const [schedules, setSchedules] = React.useState<TransferSchedule[]>([]);
  const [profileId, setProfileId] = React.useState("");
  const [direction, setDirection] = React.useState<TransferDirection>("upload");
  const [localPath, setLocalPath] = React.useState("");
  const [remotePath, setRemotePath] = React.useState("");
  const [runAt, setRunAt] = React.useState(nextHour);
  const [busy, setBusy] = React.useState(false);
  const fileProfiles = profiles.filter((profile) => FILE_PROTOCOLS.has(profile.protocol));
  const profileNames = React.useMemo(() => new Map(profiles.map((profile) => [profile.id, profile.name])), [profiles]);

  const reload = React.useCallback(async () => {
    try {
      setSchedules(await ipc.transferSchedule.list());
    } catch (err) {
      toast.error("Couldn't load scheduled transfers", { description: errorMessage(err) });
    }
  }, []);

  React.useEffect(() => {
    let active = true;
    void ipc.connections
      .list()
      .then(({ profiles: loaded }) => {
        if (!active) return;
        const supported = loaded.filter((profile) => FILE_PROTOCOLS.has(profile.protocol));
        setProfiles(supported);
        setProfileId((selected) => selected || supported[0]?.id || "");
      })
      .catch((err: unknown) => toast.error("Couldn't load saved connections", { description: errorMessage(err) }));
    void reload();
    const unsubscribeUpdated = ipc.transferSchedule.onUpdated(() => void reload());
    const unsubscribeRemoved = ipc.transferSchedule.onRemoved(() => void reload());
    return () => {
      active = false;
      unsubscribeUpdated();
      unsubscribeRemoved();
    };
  }, [reload]);

  async function pickLocalPath() {
    try {
      if (direction === "upload") {
        const result = await window.nexusAPI.dialog.showOpenDialog({
          title: "Choose a file to upload later",
          properties: ["openFile"],
        });
        if (!result.canceled) setLocalPath(result.filePaths[0] ?? "");
      } else {
        const result = await window.nexusAPI.dialog.showSaveDialog({ title: "Choose the future download path" });
        if (!result.canceled && result.filePath) setLocalPath(result.filePath);
      }
    } catch (err) {
      toast.error("Couldn't choose the local path", { description: errorMessage(err) });
    }
  }

  async function createSchedule() {
    const runAtMs = new Date(runAt).getTime();
    if (!Number.isFinite(runAtMs) || runAtMs <= Date.now()) {
      toast.error("Choose a time in the future");
      return;
    }
    setBusy(true);
    try {
      await ipc.transferSchedule.create({ profileId, direction, localPath, remotePath, runAt: runAtMs });
      setLocalPath("");
      setRemotePath("");
      setRunAt(nextHour());
      await reload();
    } catch (err) {
      toast.error("Couldn't schedule the transfer", { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  async function cancelSchedule(schedule: TransferSchedule) {
    try {
      await ipc.transferSchedule.cancel({ scheduleId: schedule.id });
      await reload();
    } catch (err) {
      toast.error("Couldn't cancel the schedule", { description: errorMessage(err) });
    }
  }

  async function dismissSchedule(schedule: TransferSchedule) {
    try {
      await ipc.transferSchedule.dismiss({ scheduleIds: [schedule.id] });
      await reload();
    } catch (err) {
      toast.error("Couldn't remove the schedule", { description: errorMessage(err) });
    }
  }

  const pathsValid = localPath.trim().length > 0 && remotePath.trim().length > 0;
  const timeValid = Number.isFinite(new Date(runAt).getTime()) && new Date(runAt).getTime() > Date.now();

  return (
    <section aria-label="Scheduled transfers" className="border-b border-separator">
      <div className="flex items-center gap-2 px-3 py-2 bg-control-subtle">
        <CalendarClockIcon className="size-4 text-secondary" aria-hidden="true" />
        <h2 className="text-xs font-semibold text-primary">Scheduled transfers</h2>
        <Text variant="small" color="secondary">
          One-time · Nexus must be open · empty destinations only
        </Text>
      </div>
      <div className="grid gap-2 p-3 border-b border-separator md:grid-cols-2 xl:grid-cols-5">
        <Field label="Saved connection">
          <Select value={profileId} onValueChange={setProfileId}>
            <SelectTrigger>
              <SelectValue placeholder="Choose a connection" />
            </SelectTrigger>
            <SelectContent>
              {fileProfiles.map((profile) => (
                <SelectItem key={profile.id} value={profile.id}>
                  {profile.name} ({profile.protocol.toUpperCase()})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Direction">
          <Select value={direction} onValueChange={(value) => setDirection(value as TransferDirection)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="upload">Upload</SelectItem>
              <SelectItem value="download">Download</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label={direction === "upload" ? "Local source file" : "Local destination file"}>
          <div className="flex gap-1">
            <Input
              value={localPath}
              onChange={(event) => setLocalPath(event.target.value)}
              placeholder="/path/to/file"
            />
            <Button size="small" variant="filled" onClick={() => void pickLocalPath()}>
              Choose
            </Button>
          </div>
        </Field>
        <Field label="Remote file path">
          <Input
            value={remotePath}
            onChange={(event) => setRemotePath(event.target.value)}
            placeholder="/path/to/file"
          />
        </Field>
        <div className="flex items-end gap-2">
          <Field label="Run once at" className="flex-1">
            <Input type="datetime-local" value={runAt} onChange={(event) => setRunAt(event.target.value)} />
          </Field>
          <Button
            variant="accent"
            disabled={busy || fileProfiles.length === 0 || !profileId || !pathsValid || !timeValid}
            onClick={() => void createSchedule()}
          >
            Schedule
          </Button>
        </div>
      </div>
      <p className="px-3 py-2 text-[11px] text-tertiary">
        Single files only; folders and overwrite schedules are unsupported. Uploads remember the local source version.
        Downloads capture the remote source when they start. Any destination that already exists at run time is left
        untouched and marked for review. Interactive passwords/MFA need a person and cannot run unattended; SSH servers
        must provide SFTP. Runs missed while Nexus is closed are not replayed.
      </p>
      {schedules.length === 0 ? (
        <EmptyResults>No scheduled transfers.</EmptyResults>
      ) : (
        schedules.map((schedule) => (
          <div key={schedule.id} className="flex items-center gap-2 border-t border-separator px-3 py-2">
            <Text variant="small" className="w-16 shrink-0">
              {schedule.direction === "upload" ? "Upload" : "Download"}
            </Text>
            <Text variant="small" truncate className="min-w-0 flex-1" title={schedule.localPath}>
              {schedule.localPath}
            </Text>
            <Text
              variant="small"
              color="tertiary"
              className="max-w-[25%] shrink-0 truncate"
              title={schedule.remotePath}
            >
              {schedule.remotePath}
            </Text>
            <div className="w-44 shrink-0">
              <Text variant="small" className="block">
                {schedule.status === "scheduled" ? new Date(schedule.runAt).toLocaleString() : schedule.status}
              </Text>
              <Text variant="small" color="tertiary" truncate title={schedule.message}>
                {profileNames.get(schedule.profileId) ?? "Connection removed"}
                {schedule.message ? ` · ${schedule.message}` : ""}
              </Text>
            </div>
            {schedule.status === "scheduled" || schedule.status === "running" ? (
              <Button
                size="small"
                variant="transparent"
                iconOnly
                disabled={schedule.message === "Canceling..."}
                aria-label={`Cancel scheduled transfer of ${schedule.localPath}`}
                title="Cancel scheduled transfer"
                onClick={() => void cancelSchedule(schedule)}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : (
              <Button
                size="small"
                variant="transparent"
                iconOnly
                aria-label={`Remove scheduled transfer of ${schedule.localPath}`}
                title="Remove from the list"
                onClick={() => void dismissSchedule(schedule)}
              >
                <XIcon className="size-3.5" />
              </Button>
            )}
          </div>
        ))
      )}
    </section>
  );
}
