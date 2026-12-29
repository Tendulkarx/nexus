import { Button, ProtocolBadge, ProtocolIcon, PROTOCOL_TEXT, PROTOCOL_TINT, focusRing } from "@renderer/lib/ui";
import { Loader2Icon, MoreHorizontalIcon, PlugIcon, StarIcon } from "lucide-react";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { effectiveAuthType, protocolInfo } from "@shared/protocols";
import { cn } from "@renderer/lib/cn";
import { AUTH_LABEL, connectionAddress } from "./profile-labels";

interface ProfileCardProps {
  profile: ConnectionProfileDTO;
  connecting: boolean;
  onConnect: () => void;
  selected: boolean;
  favorite: boolean;
  onSelect: () => void;
  onFavorite: () => void;
  onMenu: () => void;
}

export function ProfileCard({
  profile,
  connecting,
  onConnect,
  selected,
  favorite,
  onSelect,
  onFavorite,
  onMenu,
}: ProfileCardProps) {
  const { color } = protocolInfo(profile.protocol);
  const address = connectionAddress(profile);

  return (
    <article
      className="connection-card group relative flex min-w-0 flex-col rounded-card border"
      data-selected={selected}
      onClick={onSelect}
      onDoubleClick={() => {
        if (!connecting) onConnect();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onSelect();
        onMenu();
      }}
    >
      <div className="flex items-start gap-1 px-3 pt-3">
        <button
          type="button"
          onClick={onSelect}
          aria-label={`Select ${profile.name}`}
          aria-pressed={selected}
          className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-medium text-left", focusRing)}
        >
          <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-medium", PROTOCOL_TINT[color])}>
            <ProtocolIcon protocol={profile.protocol} className={cn("size-5", PROTOCOL_TEXT[color])} />
          </span>
          <span className="min-w-0">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-primary" title={profile.name}>
                {profile.name}
              </span>
              {profile.color && (
                <span
                  className="size-2 shrink-0 rounded-[2px]"
                  style={{ backgroundColor: profile.color }}
                  role="img"
                  aria-label="Connection color"
                  title="Connection color"
                />
              )}
            </span>
            <span className="block truncate text-xs text-secondary" title={address}>
              {address}
            </span>
          </span>
        </button>
        <div className="flex shrink-0" onDoubleClick={(event) => event.stopPropagation()}>
          <Button
            variant="transparent"
            size="small"
            iconOnly
            onClick={onFavorite}
            aria-label={`${favorite ? "Remove" : "Add"} ${profile.name} ${favorite ? "from" : "to"} favorites`}
            aria-pressed={favorite}
            title={favorite ? "Remove from favorites" : "Add to favorites"}
          >
            <StarIcon className={cn("size-3.5", favorite ? "fill-current text-support-orange" : "text-tertiary")} />
          </Button>
          <Button
            variant="transparent"
            size="small"
            iconOnly
            onClick={onMenu}
            aria-label={`More actions for ${profile.name}`}
            title="More actions"
          >
            <MoreHorizontalIcon className="size-4 text-secondary" />
          </Button>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 px-3 pb-3 pt-2">
        <div className="flex min-w-0 items-center gap-2">
          <ProtocolBadge protocol={profile.protocol} size="small" />
          {profile.protocol !== "serial" && (
            <span
              className="truncate text-xs text-tertiary"
              title={AUTH_LABEL[effectiveAuthType(profile.protocol, profile.authType)]}
            >
              {AUTH_LABEL[effectiveAuthType(profile.protocol, profile.authType)]}
            </span>
          )}
        </div>
        <Button
          variant={selected ? "accent" : "filled"}
          size="small"
          className="shrink-0"
          onClick={onConnect}
          onDoubleClick={(event) => event.stopPropagation()}
          disabled={connecting}
          aria-label={`${connecting ? "Connecting to" : "Connect to"} ${profile.name}`}
        >
          {connecting ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlugIcon className="size-3.5" />}
          {connecting ? "Connecting…" : "Connect"}
        </Button>
      </div>
    </article>
  );
}
