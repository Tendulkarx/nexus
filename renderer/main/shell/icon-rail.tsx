/**
 * Slim icon rail down the whole left edge that picks which view the shell's sidebar shows.
 * Clicking the view that's already active collapses the sidebar; clicking
 * any view while collapsed reopens it.
 */
import * as React from "react";
import { TerminalSquareIcon, FolderIcon, ArrowLeftRightIcon, WrenchIcon, ServerIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { focusRing } from "@renderer/lib/ui";

export type SidebarView = "sessions" | "files" | "tunnels" | "tools" | "servers";

/** Each icon keeps its own colour, so the narrow strip can be read without labels. */
const ITEMS: { id: SidebarView; label: string; icon: React.ComponentType<{ className?: string }>; color: string }[] = [
  { id: "sessions", label: "Sessions", icon: TerminalSquareIcon, color: "text-support-purple" },
  { id: "files", label: "Files", icon: FolderIcon, color: "text-support-blue" },
  { id: "tunnels", label: "SSH tunnels", icon: ArrowLeftRightIcon, color: "text-support-orange" },
  { id: "tools", label: "Tools", icon: WrenchIcon, color: "text-support-yellow" },
  { id: "servers", label: "Local servers", icon: ServerIcon, color: "text-support-teal" },
];

export const SIDEBAR_VIEW_LABEL: Record<SidebarView, string> = Object.fromEntries(
  ITEMS.map((i) => [i.id, i.label]),
) as Record<SidebarView, string>;

interface IconRailProps {
  view: SidebarView;
  collapsed: boolean;
  onSelect: (view: SidebarView) => void;
}

export function IconRail({ view, collapsed, onSelect }: IconRailProps) {
  return (
    <nav aria-label="Sidebar views" className="flex flex-col items-center gap-1 w-10 shrink-0 py-1">
      {ITEMS.map(({ id, label, icon: Icon, color }) => {
        const active = view === id && !collapsed;
        return (
          <button
            key={id}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={active}
            onClick={() => onSelect(id)}
            className={cn(
              "flex size-[30px] items-center justify-center rounded-medium transition-colors",
              focusRing,
              color,
              active ? "bg-control" : "hover:bg-control-subtle",
            )}
          >
            <Icon className="size-[18px]" />
          </button>
        );
      })}
    </nav>
  );
}
