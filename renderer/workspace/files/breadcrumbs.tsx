import * as React from "react";
import { Button } from "@renderer/lib/ui";
import { ChevronRightIcon, HomeIcon } from "lucide-react";

interface BreadcrumbsProps {
  path: string;
  /** The session's home folder (the local home for the local pane). */
  homePath: string;
  onNavigate: (path: string) => void;
}

function splitPath(path: string): { label: string; path: string }[] {
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  return [
    { label: "/", path: "/" },
    ...parts.map((part, i) => ({ label: part, path: "/" + parts.slice(0, i + 1).join("/") })),
  ];
}

/**
 * Home button, then each folder from the root; the current folder is plain text.
 * When they don't all fit, the row scrolls and stays at the current folder.
 */
export function Breadcrumbs({ path, homePath, onNavigate }: BreadcrumbsProps) {
  const segments = splitPath(path);
  const listRef = React.useRef<HTMLOListElement>(null);
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const showCurrent = () => (list.scrollLeft = list.scrollWidth);
    showCurrent();
    const observer = new ResizeObserver(showCurrent);
    observer.observe(list);
    return () => observer.disconnect();
  }, [path]);
  const atHome = path.replace(/\/+$/, "") === homePath.replace(/\/+$/, "");

  return (
    <nav aria-label="Folder path" className="flex items-center gap-0.5 px-2 py-0.5 min-w-0">
      <Button
        variant="transparent"
        size="small"
        iconOnly
        onClick={() => onNavigate(homePath)}
        disabled={!homePath || atHome}
        aria-label="Home"
        title={homePath ? `Home (${homePath})` : "Home"}
      >
        <HomeIcon className="size-3.5 text-secondary" />
      </Button>

      <ol ref={listRef} className="flex items-center gap-0.5 min-w-0 overflow-x-auto [scrollbar-width:none]">
        {segments.map((seg, i) => {
          const current = i === segments.length - 1;
          return (
            <li key={seg.path} className="flex items-center gap-0.5 shrink-0">
              {i > 0 && <ChevronRightIcon className="size-3 text-quaternary shrink-0" aria-hidden="true" />}
              {current ? (
                <span aria-current="page" className="px-1.5 text-xs text-primary font-medium truncate max-w-[160px]">
                  {seg.label}
                </span>
              ) : (
                <Button
                  variant="transparent"
                  size="small"
                  onClick={() => onNavigate(seg.path)}
                  className="min-w-0 max-w-[120px] px-1.5 text-secondary font-normal"
                  title={seg.path}
                >
                  <span className="truncate">{seg.label}</span>
                </Button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
