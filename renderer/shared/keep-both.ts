/** The name a "Keep Both" copy gets. Shared by the first transfer (renderer) and retries (main). Pure. */

/** Double extensions kept together, so "site.tar.gz" becomes "site (2).tar.gz". */
const COMPOUND_EXTENSIONS = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];

function splitName(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) return { stem: name, ext: "" };
  const lower = name.toLowerCase();
  const compound = COMPOUND_EXTENSIONS.find((e) => lower.endsWith(e) && lower.length > e.length);
  if (compound) return { stem: name.slice(0, -compound.length), ext: name.slice(-compound.length) };
  const dot = name.lastIndexOf(".");
  // ".bashrc" has no extension; neither does "name." (keep it as typed).
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/**
 * First "stem (n)ext" not in `taken` (compared case-insensitively, since macOS
 * and many servers' filesystems are). A name already ending in " (n)" counts on from n.
 */
export function keepBothName(name: string, taken: ReadonlySet<string>, isDir = false): string {
  const lowerTaken = new Set([...taken].map((t) => t.toLowerCase()));
  const { stem, ext } = splitName(name, isDir);
  const numbered = /^(.*) \((\d+)\)$/.exec(stem);
  const root = numbered ? numbered[1] : stem;
  let n = numbered ? Number(numbered[2]) + 1 : 2;
  for (;;) {
    const candidate = `${root} (${n})${ext}`;
    if (!lowerTaken.has(candidate.toLowerCase())) return candidate;
    n++;
  }
}
