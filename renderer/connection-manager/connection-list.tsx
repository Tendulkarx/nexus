/**
 * The connection list body: loading, a load error with Retry, the right
 * empty state (no connections yet vs. filters hiding them all), or the
 * profiles as cards or rows, under folder headings.
 */
import { Loader2Icon, SearchXIcon, ServerIcon, FilterXIcon } from "lucide-react";
import { Button, EmptyState, ErrorState } from "@renderer/lib/ui";
import { errorMessage } from "@shared/error-message";
import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import { ProfileCard } from "./profile-card";
import { ProfileRow } from "./profile-row";
import type { ViewMode } from "./connections-toolbar";

export interface ConnectionSection {
  key: string;
  name: string | null;
  profiles: ConnectionProfileDTO[];
}

interface ConnectionListProps {
  status: "pending" | "error" | "success";
  error?: unknown;
  onRetry: () => void;
  sections: ConnectionSection[];
  emptyKind: "no-connections" | "no-search-match" | "no-filter-match" | null;
  viewMode: ViewMode;
  isConnecting: (profileId: string) => boolean;
  onConnect: (profile: ConnectionProfileDTO) => void;
  onEdit: (profile: ConnectionProfileDTO) => void;
  onDuplicate: (profile: ConnectionProfileDTO) => void;
  onDelete: (profile: ConnectionProfileDTO) => void;
  onNewConnection: () => void;
  onClearSearch: () => void;
  onClearFilters: () => void;
  selectedId: string | null;
  favorites: readonly string[];
  onSelect: (profile: ConnectionProfileDTO) => void;
  onFavorite: (profile: ConnectionProfileDTO) => void;
  onMenu: (profile: ConnectionProfileDTO) => void;
}

export function ConnectionList(props: ConnectionListProps) {
  const { status, error, onRetry, sections, emptyKind, viewMode } = props;

  if (status === "pending") {
    return (
      <div className="flex items-center justify-center h-32" role="status" aria-label="Loading connections">
        <Loader2Icon className="size-5 animate-spin text-tertiary" />
      </div>
    );
  }
  if (status === "error") {
    return <ErrorState title="Couldn't load your connections" detail={errorMessage(error)} onRetry={onRetry} />;
  }
  if (emptyKind === "no-connections") {
    return (
      <EmptyState
        icon={ServerIcon}
        title="No connections yet"
        description="Add a server to connect to it over SSH, SFTP, FTP, RDP, VNC and more."
        actions={
          <Button variant="accent" onClick={props.onNewConnection}>
            Add Connection
          </Button>
        }
      />
    );
  }
  if (emptyKind === "no-search-match") {
    return (
      <EmptyState
        icon={SearchXIcon}
        title="No connections match your search"
        actions={<Button onClick={props.onClearSearch}>Clear Search</Button>}
      />
    );
  }
  if (emptyKind === "no-filter-match") {
    return (
      <EmptyState
        icon={FilterXIcon}
        title="No connections match these filters"
        description="Try a different tag or Show option."
        actions={<Button onClick={props.onClearFilters}>Clear Filters</Button>}
      />
    );
  }

  return (
    <div className="flex flex-col gap-1 py-2">
      {sections.map((section) => (
        <section key={section.key} aria-label={section.name ?? "Connections"}>
          {section.name && (
            <h3 className="flex items-center gap-2 px-5 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-secondary">
              {section.name}
              <span className="font-normal text-tertiary">{section.profiles.length}</span>
            </h3>
          )}
          {viewMode === "grid" ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-3 px-5 py-2">
              {section.profiles.map((profile) => (
                <ProfileCard
                  key={profile.id}
                  profile={profile}
                  {...handlers(props, profile)}
                  onFavorite={() => props.onFavorite(profile)}
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col">
              {section.profiles.map((profile) => (
                <ProfileRow key={profile.id} profile={profile} {...handlers(props, profile)} />
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

function handlers(props: ConnectionListProps, profile: ConnectionProfileDTO) {
  return {
    connecting: props.isConnecting(profile.id),
    onConnect: () => props.onConnect(profile),
    onEdit: () => props.onEdit(profile),
    onDuplicate: () => props.onDuplicate(profile),
    onDelete: () => props.onDelete(profile),
    selected: props.selectedId === profile.id,
    favorite: props.favorites.includes(profile.id),
    onSelect: () => props.onSelect(profile),
    onMenu: () => props.onMenu(profile),
  };
}
