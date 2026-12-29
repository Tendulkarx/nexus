import { EditIcon, Loader2Icon, MoreHorizontalIcon, PlugIcon, StarIcon } from "lucide-react";
import { Badge, Button, ProtocolBadge } from "@renderer/lib/ui";
import { effectiveAuthType } from "@shared/protocols";
import type { ConnectionProfileDTO, Folder } from "@shared/ipc-contract";
import { folderLabel } from "./folder-label";
import { formatLastConnected, ReachabilityStatus } from "./connection-health";
import { AUTH_LABEL } from "./profile-labels";

export function ConnectionDetails({
  profile,
  folders,
  favorite,
  connecting,
  onConnect,
  onEdit,
  onMenu,
  onFavorite,
}: {
  profile: ConnectionProfileDTO | null;
  folders: Folder[];
  favorite: boolean;
  connecting: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onMenu: () => void;
  onFavorite: () => void;
}) {
  if (!profile)
    return (
      <aside
        aria-label="Connection details"
        className="w-72 shrink-0 border-l border-separator p-5 text-sm text-secondary"
      >
        Select a connection to see its details.
      </aside>
    );
  const folder = folders.find((item) => item.id === profile.folderId);
  const fields = [
    ["Host", profile.host],
    ["Port", String(profile.port)],
    ["Username", profile.username || "—"],
    ["Authentication", AUTH_LABEL[effectiveAuthType(profile.protocol, profile.authType)]],
    ["Group", folder ? folderLabel(folder, folders) : "Ungrouped"],
    ["Last connected", formatLastConnected(profile.lastConnectedAt)],
  ];
  return (
    <aside aria-label="Connection details" className="w-72 shrink-0 overflow-y-auto border-l border-separator p-5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-base font-semibold text-primary">{profile.name}</h2>
          <ProtocolBadge protocol={profile.protocol} size="small" />
        </div>
        <Button
          variant="transparent"
          size="small"
          iconOnly
          onClick={onFavorite}
          aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
          aria-pressed={favorite}
        >
          <StarIcon className={favorite ? "size-4 fill-current text-support-orange" : "size-4"} />
        </Button>
        <Button
          variant="transparent"
          size="small"
          iconOnly
          onClick={onMenu}
          aria-label={`More actions for ${profile.name}`}
        >
          <MoreHorizontalIcon className="size-4" />
        </Button>
      </div>
      <div className="mt-4 flex gap-2">
        <Button variant="accent" size="small" className="flex-1" onClick={onConnect} disabled={connecting}>
          {connecting ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlugIcon className="size-3.5" />}
          {connecting ? "Connecting…" : "Connect"}
        </Button>
        <Button variant="filled" size="small" onClick={onEdit}>
          <EditIcon className="size-3.5" /> Edit
        </Button>
      </div>
      <dl className="mt-5 space-y-3">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-tertiary">{label}</dt>
            <dd className="mt-0.5 break-words text-sm text-primary">{value}</dd>
          </div>
        ))}
        {profile.protocol !== "serial" && (
          <div>
            <dt className="text-xs text-tertiary">Direct port check</dt>
            <dd className="mt-0.5 text-sm text-primary">
              <ReachabilityStatus host={profile.host} port={profile.port} />
            </dd>
          </div>
        )}
      </dl>
      {profile.tags.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-1">
          {profile.tags.map((tag) => (
            <Badge key={tag} color="secondary" size="small">
              {tag}
            </Badge>
          ))}
        </div>
      )}
    </aside>
  );
}
