/**
 * ⌘F over a terminal: a compact find bar driving @xterm/addon-search.
 * Highlights as you type, Return / ⇧Return step to the next / previous match,
 * Aa and .* toggle case-sensitive and regex search, Esc closes and gives the
 * terminal focus back (TerminalPane's onClose does the refocus).
 */
import * as React from "react";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { cn } from "@renderer/lib/cn";
import { SEARCH_DECORATIONS } from "./terminal-theme";
import { describeSearchResults, isSearchablePattern, type SearchResults } from "./terminal-search";

interface TerminalFindBarProps {
  search: SearchAddon;
  /** Bumped each time ⌘F is pressed while the bar is open: refocuses and selects the query. */
  focusSignal: number;
  onClose: () => void;
}

function ToggleButton({
  pressed,
  onToggle,
  label,
  children,
}: {
  pressed: boolean;
  onToggle: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={cn(
        "h-6 min-w-6 rounded px-1 font-mono text-[11px] transition-colors",
        pressed ? "bg-accent/25 text-primary" : "text-tertiary hover:bg-control-subtle hover:text-primary",
      )}
    >
      {children}
    </button>
  );
}

export function TerminalFindBar({ search, focusSignal, onClose }: TerminalFindBarProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [query, setQuery] = React.useState("");
  const [caseSensitive, setCaseSensitive] = React.useState(false);
  const [regex, setRegex] = React.useState(false);
  const [results, setResults] = React.useState<SearchResults | null>(null);
  const valid = isSearchablePattern(query, regex);

  React.useEffect(() => {
    const sub = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }),
    );
    return () => {
      sub.dispose();
      search.clearDecorations();
    };
  }, [search]);

  React.useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusSignal]);

  const options = React.useCallback(
    (incremental: boolean): ISearchOptions => ({ caseSensitive, regex, incremental, decorations: SEARCH_DECORATIONS }),
    [caseSensitive, regex],
  );

  // Incremental: re-run as the query or a toggle changes, keeping the current match where it still fits.
  React.useEffect(() => {
    if (!query || !valid) {
      search.clearDecorations();
      setResults(null);
      return;
    }
    search.findNext(query, options(true));
  }, [search, query, valid, options]);

  function step(backwards: boolean) {
    if (!query || !valid) return;
    if (backwards) search.findPrevious(query, options(false));
    else search.findNext(query, options(false));
  }

  const status = describeSearchResults(query, valid, results);

  return (
    <div
      role="search"
      aria-label="Find in terminal"
      className="absolute top-2 right-3 z-10 flex items-center gap-1 rounded-medium border border-separator bg-[var(--bg-secondary)] px-1.5 py-1 shadow-lg"
    >
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey);
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder="Find"
        aria-label="Find"
        aria-invalid={!valid}
        spellCheck={false}
        className={cn(
          "h-6 w-44 rounded bg-control-subtle px-2 text-xs text-primary outline-none placeholder:text-tertiary",
          !valid && "ring-1 ring-support-red",
        )}
      />
      <span className="min-w-16 text-right text-[11px] tabular-nums text-tertiary" aria-live="polite">
        {status}
      </span>
      <ToggleButton pressed={caseSensitive} onToggle={() => setCaseSensitive((v) => !v)} label="Match case">
        Aa
      </ToggleButton>
      <ToggleButton pressed={regex} onToggle={() => setRegex((v) => !v)} label="Use regular expression">
        .*
      </ToggleButton>
      <button
        type="button"
        aria-label="Previous match"
        title="Previous match (⇧Return)"
        disabled={!query || !valid}
        onClick={() => step(true)}
        className="flex size-6 items-center justify-center rounded text-secondary hover:bg-control-subtle disabled:opacity-40"
      >
        <ChevronUpIcon className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="Next match"
        title="Next match (Return)"
        disabled={!query || !valid}
        onClick={() => step(false)}
        className="flex size-6 items-center justify-center rounded text-secondary hover:bg-control-subtle disabled:opacity-40"
      >
        <ChevronDownIcon className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="Close find bar"
        title="Close (Esc)"
        onClick={onClose}
        className="flex size-6 items-center justify-center rounded text-secondary hover:bg-control-subtle"
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
