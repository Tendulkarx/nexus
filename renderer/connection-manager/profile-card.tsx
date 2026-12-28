import { Text, Badge, Button, ProtocolBadge, ProtocolIcon, PROTOCOL_TEXT } from "@renderer/lib/ui";
import { Loader2Icon, EditIcon, Trash2Icon, PlugIcon, UserIcon, KeyRoundIcon, CopyIcon } from "lucide-react";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { effectiveAuthType, protocolInfo, type ProtocolColor } from "@shared/protocols";
import { cn } from "@renderer/lib/cn";
import { ReachabilityStatus, formatLastConnected } from "./connection-health";
import { AUTH_LABEL } from "./profile-labels";

interface ProfileCardProps {
  profile: ConnectionProfileDTO;
  connecting: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}

/** A faint wash of the protocol's colour behind the card. */
const CARD_WASH: Record<ProtocolColor, string> = {
  blue: "from-support-blue/12",
  green: "from-support-green/12",
  purple: "from-support-purple/12",
  orange: "from-support-orange/12",
  magenta: "from-support-magenta/12",
  red: "from-support-red/12",
  yellow: "from-support-yellow/12",
  teal: "from-support-teal/12",
  secondary: "from-fg/5",
};

export function ProfileCard({ profile, connecting, onConnect, onEdit, onDuplicate, onDelete }: ProfileCardProps) {
  const { color } = protocolInfo(profile.protocol);
  return (
    <div
      className={cn(
        "group relative flex flex-col gap-3 p-4 rounded-card border border-field bg-gradient-to-br to-transparent",
        CARD_WASH[color],
        "hover:border-separator transition-colors cursor-default",
      )}
      style={profile.color ? { borderLeft: `3px solid ${profile.color}` } : undefined}
      onDoubleClick={() => {
        if (!connecting) onConnect();
      }}
    >
      {/* Protocol icon + name + host */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="relative shrink-0 size-8 rounded-full bg-control flex items-center justify-center">
            <ProtocolIcon protocol={profile.protocol} className={cn("size-4", PROTOCOL_TEXT[color])} />
            {profile.color && (
              <span
                aria-hidden="true"
                className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border border-bg"
                style={{ backgroundColor: profile.color }}
              />
            )}
          </div>
          <div className="min-w-0">
            <Text variant="strong" truncate as="p">
              {profile.name}
            </Text>
            <Text variant="small" color="secondary" truncate as="p">
              {profile.host}:{profile.port}
            </Text>
          </div>
        </div>
        <ProtocolBadge protocol={profile.protocol} size="small" />
      </div>

      {/* User + sign-in method */}
      {profile.protocol !== "serial" && (
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 min-w-0">
            <UserIcon className="size-3.5 text-tertiary shrink-0" aria-hidden="true" />
            <Text variant="small" color="secondary" truncate>
              {profile.username || "No user"}
            </Text>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <KeyRoundIcon className="size-3.5 text-tertiary" aria-hidden="true" />
            <Text variant="small" color="tertiary">
              {AUTH_LABEL[effectiveAuthType(profile.protocol, profile.authType)]}
            </Text>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {profile.protocol !== "serial" && (
          <Text variant="small" color="tertiary">
            <ReachabilityStatus host={profile.host} port={profile.port} />
          </Text>
        )}
        <Text variant="small" color="tertiary">
          Last connected: {formatLastConnected(profile.lastConnectedAt)}
        </Text>
      </div>

      {/* Tags */}
      {profile.tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {profile.tags.map((tag) => (
            <Badge key={tag} color="secondary" size="small">
              {tag}
            </Badge>
          ))}
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center gap-2 pt-1" onDoubleClick={(e) => e.stopPropagation()}>
        <Button variant="accent" size="small" className="flex-1" onClick={onConnect} disabled={connecting}>
          {connecting ? (
            <>
              <Loader2Icon className="size-3.5 animate-spin" />
              Connecting…
            </>
          ) : (
            <>
              <PlugIcon className="size-3.5" />
              Connect
            </>
          )}
        </Button>
        <Button variant="transparent" size="small" iconOnly onClick={onEdit} aria-label={`Edit ${profile.name}`}>
          <EditIcon className="size-3.5 text-secondary" />
        </Button>
        <Button variant="transparent" size="small" iconOnly onClick={onDuplicate} aria-label={`Duplicate ${profile.name}`}>
          <CopyIcon className="size-3.5 text-secondary" />
        </Button>
        <Button variant="transparent" size="small" iconOnly onClick={onDelete} aria-label={`Delete ${profile.name}`}>
          <Trash2Icon className="size-3.5 text-secondary" />
        </Button>
      </div>
    </div>
  );
}
