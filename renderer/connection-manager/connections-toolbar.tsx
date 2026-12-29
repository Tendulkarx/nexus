/**
 * The connection list's header: filter field, Show menu, count, grid/list
 * switch, New Connection and the More menu, then the tag chips.
 */
import { LayoutGridIcon, ListIcon, MoreHorizontalIcon, PanelRightIcon, PlusIcon, TagIcon } from "lucide-react";
import {
  Button,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Text,
  focusRing,
} from "@renderer/lib/ui";
import { cn } from "@renderer/lib/cn";
import { showItemKey, showItemTitle, type ShowItem } from "./connection-filters";

export type ViewMode = "grid" | "list";

interface ConnectionsToolbarProps {
  search: string;
  onSearchChange: (value: string) => void;
  show: ShowItem;
  showOptions: { item: ShowItem; count: number; label?: string }[];
  onShowChange: (item: ShowItem) => void;
  matchCount: number;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  allTags: string[];
  selectedTags: string[];
  onToggleTag: (tag: string) => void;
  onClearTags: () => void;
  onNewConnection: () => void;
  onMoreActions: () => void;
  detailsVisible: boolean;
  onToggleDetails: () => void;
}

export function ConnectionsToolbar({
  search,
  onSearchChange,
  show,
  showOptions,
  onShowChange,
  matchCount,
  viewMode,
  onViewModeChange,
  allTags,
  selectedTags,
  onToggleTag,
  onClearTags,
  onNewConnection,
  onMoreActions,
  detailsVisible,
  onToggleDetails,
}: ConnectionsToolbarProps) {
  return (
    <div className="flex flex-col gap-2 border-b border-separator bg-bg px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="small"
          variant="filled"
          type="search"
          placeholder="Filter…"
          aria-label="Filter connections"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          className="w-40 min-w-28 max-w-64 flex-1"
        />
        <Select
          value={showItemKey(show)}
          onValueChange={(key) => {
            const option = showOptions.find((o) => showItemKey(o.item) === key);
            if (option) onShowChange(option.item);
          }}
        >
          <SelectTrigger size="small" aria-label="Show" className="w-40 min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {showOptions.map(({ item, count, label }) => (
              <SelectItem key={showItemKey(item)} value={showItemKey(item)}>
                {`${item.kind === "folder" ? "Group: " : ""}${label ?? showItemTitle(item)} (${count})`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex items-center gap-1">
          <SegmentedControl
            aria-label="View"
            size="small"
            value={viewMode}
            onValueChange={onViewModeChange}
            options={[
              { value: "grid", label: null, icon: LayoutGridIcon, "aria-label": "Grid view" },
              { value: "list", label: null, icon: ListIcon, "aria-label": "List view" },
            ]}
          />
          <Button
            iconOnly
            variant="transparent"
            size="small"
            onClick={onToggleDetails}
            aria-label={detailsVisible ? "Hide details" : "Show details"}
            aria-pressed={detailsVisible}
          >
            <PanelRightIcon className="size-3.5" />
          </Button>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Text variant="small" color="tertiary" className="min-w-0 flex-1" aria-live="polite">
          {matchCount} connection{matchCount === 1 ? "" : "s"}
        </Text>
        <Button variant="accent" size="small" onClick={onNewConnection}>
          <PlusIcon className="size-3.5 shrink-0" />
          New Connection
        </Button>
        <Button iconOnly variant="transparent" size="small" onClick={onMoreActions} aria-label="More actions">
          <MoreHorizontalIcon className="size-3.5" />
        </Button>
      </div>
      {allTags.length > 0 && (
        <div role="group" aria-label="Filter by tag" className="flex flex-wrap items-center gap-1.5">
          {allTags.map((tag) => {
            const active = selectedTags.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleTag(tag)}
                className={cn(
                  "flex items-center gap-1 rounded-pill border px-2.5 py-0.5 text-xs transition-colors",
                  focusRing,
                  active
                    ? "border-accent bg-accent/10 text-primary"
                    : "border-separator text-secondary hover:text-primary",
                )}
              >
                <TagIcon className="size-3" aria-hidden="true" />
                {tag}
              </button>
            );
          })}
          {selectedTags.length > 0 && (
            <Button variant="transparent" size="small" className="h-6 px-1.5 text-tertiary" onClick={onClearTags}>
              Clear
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
