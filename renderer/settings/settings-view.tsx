import { useState, useEffect } from "react";
import { ScrollArea, SplitView, SidebarList, SidebarListItem } from "@renderer/lib/ui";
import {
  PaletteIcon,
  BellIcon,
  SparklesIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
  HighlighterIcon,
  PlugIcon,
  FolderIcon,
  MonitorIcon,
  KeyboardIcon,
} from "lucide-react";
import { useTheme } from "@renderer/lib/hooks";
import { AppearanceSettings } from "./sections/appearance";
import { TerminalSettings } from "./sections/terminal";
import { HighlightSettings } from "./sections/highlighting";
import { SessionSettings } from "./sections/sessions";
import { FileSettings } from "./sections/files";
import { RemoteDesktopSettings } from "./sections/remote-desktop";
import { ShortcutSettings } from "./sections/shortcuts";
import { NotificationSettings } from "./sections/notifications";
import { AiSuggestSettings } from "./sections/ai-suggestions";
import { ConnectionSyncSettings } from "./sections/sync";

type SettingsCategory =
  | "appearance"
  | "terminal"
  | "highlighting"
  | "sessions"
  | "files"
  | "remoteDesktop"
  | "shortcuts"
  | "notifications"
  | "aiSuggestions"
  | "sync";

const CATEGORIES: { id: SettingsCategory; title: string; icon: React.ReactNode }[] = [
  { id: "appearance", title: "Appearance", icon: <PaletteIcon className="size-4" /> },
  { id: "terminal", title: "Terminal", icon: <SquareTerminalIcon className="size-4" /> },
  { id: "highlighting", title: "Highlighting", icon: <HighlighterIcon className="size-4" /> },
  { id: "sessions", title: "Sessions", icon: <PlugIcon className="size-4" /> },
  { id: "files", title: "Files", icon: <FolderIcon className="size-4" /> },
  { id: "remoteDesktop", title: "Remote Desktop", icon: <MonitorIcon className="size-4" /> },
  { id: "shortcuts", title: "Keyboard Shortcuts", icon: <KeyboardIcon className="size-4" /> },
  { id: "notifications", title: "Notifications", icon: <BellIcon className="size-4" /> },
  { id: "aiSuggestions", title: "AI Suggestions", icon: <SparklesIcon className="size-4" /> },
  { id: "sync", title: "Sync", icon: <RefreshCwIcon className="size-4" /> },
];

export function SettingsView() {
  useTheme();

  const [category, setCategory] = useState<SettingsCategory>("appearance");

  // Close settings window on Escape, unless an interactive element is focused or a popover is open
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;

      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      ) {
        return;
      }

      if (document.querySelector("[data-radix-popper-content-wrapper]")) {
        return;
      }

      event.preventDefault();
      window.nexusAPI.ipc.invoke("window:closeSettings");
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const activeCategory = CATEGORIES.find((c) => c.id === category) ?? CATEGORIES[0];

  return (
    <SplitView
      storageKey="settings-sidebar"
      defaultSize={30}
      minSize={22}
      maxSize={45}
      sidebar={
        // Own header rather than Sidebar's: its drag strip sits above the actions row, which put the
        // traffic lights on top of the title. This row is the title bar, level with the lights.
        // data-vibrant-sidebar: this list is translucent over the window's vibrancy (styles.css).
        <div className="h-full flex flex-col bg-chrome" data-vibrant-sidebar="">
          <div className="drag-region flex h-10 items-center pl-20 pr-3 border-b border-separator shrink-0">
            <span className="text-sm font-semibold text-primary truncate">Settings</span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto py-1">
            <SidebarList
              items={CATEGORIES.map((c) => c.id)}
              selectedItem={category}
              onSelectedItemChange={setCategory}
              getItemKey={(id) => id}
            >
              {CATEGORIES.map((c) => (
                <SidebarListItem key={c.id} item={c.id} icon={c.icon} title={c.title} />
              ))}
            </SidebarList>
          </div>
        </div>
      }
    >
      <ScrollArea
        className="h-full"
        title={activeCategory.title}
        toolbar={
          <div className="drag-region flex h-10 items-center gap-2 px-4 border-b border-separator shrink-0">
            <span className="text-sm font-semibold text-primary">{activeCategory.title}</span>
          </div>
        }
      >
        <div className="px-4 py-4">
          {category === "appearance" && <AppearanceSettings />}
          {category === "terminal" && <TerminalSettings />}
          {category === "highlighting" && <HighlightSettings />}
          {category === "sessions" && <SessionSettings />}
          {category === "files" && <FileSettings />}
          {category === "remoteDesktop" && <RemoteDesktopSettings />}
          {category === "shortcuts" && <ShortcutSettings />}
          {category === "notifications" && <NotificationSettings />}
          {category === "aiSuggestions" && <AiSuggestSettings />}
          {category === "sync" && <ConnectionSyncSettings />}
        </div>
      </ScrollArea>
    </SplitView>
  );
}
