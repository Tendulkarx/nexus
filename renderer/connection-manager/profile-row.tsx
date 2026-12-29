import { Text, Badge, Button, ProtocolBadge } from "@renderer/lib/ui";
import { Loader2Icon, PlugIcon, MoreHorizontalIcon, StarIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { ReachabilityStatus, formatLastConnected } from "./connection-health";

interface ProfileRowProps {
  profile: ConnectionProfileDTO;
  connecting: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  selected: boolean;
  favorite: boolean;
  onSelect: () => void;
  onMenu: () => void;
}

export function ProfileRow({ profile, connecting, onConnect, selected, favorite, onSelect, onMenu }: ProfileRowProps) {
  return (
    <div
      data-selected={selected}
      className={cn(
        "selectable-row selectable-row-dense group relative flex w-full items-center gap-2 px-4 py-1.5 border-b border-separator/50 last:border-b-0 cursor-default",
      )}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect();
        onMenu();
      }}
    >
      <button
        type="button"
        aria-label={`Select ${profile.name}`}
        aria-pressed={selected}
        className="flex flex-1 min-w-0 items-center gap-2 text-left"
        onClick={onSelect}
        onDoubleClick={() => {
          if (!connecting) onConnect();
        }}
      >
        <StarIcon
          className={cn("size-3.5 shrink-0", favorite ? "fill-current text-support-orange" : "text-tertiary/30")}
          aria-label={favorite ? "Favorite" : undefined}
        />
        <ProtocolBadge protocol={profile.protocol} size="small" className="w-16 shrink-0 justify-center" />
        <Text variant="small-strong" truncate className="w-28 shrink-0">
          {profile.name}
        </Text>
        <Text variant="small" color="secondary" truncate className="flex-1 min-w-0 tabular-nums">
          {profile.host}:{profile.port}
        </Text>
        <Text variant="small" color="tertiary" truncate className="hidden 2xl:block w-24 shrink-0">
          {profile.username}
        </Text>
        <span className="hidden 2xl:flex items-center gap-1 w-20 shrink-0 overflow-hidden">
          {profile.tags.map((tag) => (
            <Badge key={tag} color="secondary" size="small" className="shrink-0">
              {tag}
            </Badge>
          ))}
        </span>
        {profile.protocol !== "serial" && (
          <Text variant="small" color="tertiary" className="hidden 2xl:block w-32 shrink-0">
            <ReachabilityStatus host={profile.host} port={profile.port} />
          </Text>
        )}
        <Text variant="small" color="tertiary" truncate className="hidden 2xl:block w-28 shrink-0">
          Last: {formatLastConnected(profile.lastConnectedAt)}
        </Text>
      </button>
      <Button
        variant="transparent"
        size="small"
        iconOnly
        className="shrink-0"
        onClick={() => {
          onSelect();
          onMenu();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        aria-label={`More actions for ${profile.name}`}
      >
        <MoreHorizontalIcon className="size-3.5 text-secondary" />
      </Button>
      <Button
        variant="accent"
        size="small"
        iconOnly
        className="shrink-0"
        onClick={onConnect}
        onDoubleClick={(e) => e.stopPropagation()}
        disabled={connecting}
        aria-label={`${connecting ? "Connecting to" : "Connect to"} ${profile.name}`}
        title={connecting ? "Connecting…" : "Connect"}
      >
        {connecting ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlugIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
