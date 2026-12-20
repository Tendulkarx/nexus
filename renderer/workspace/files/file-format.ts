/**
 * How the file panes and the transfer queue show sizes, speeds, times left,
 * dates and kinds. Pure (no DOM), so it's unit tested; `now` and the locale
 * are parameters where the output depends on them.
 */
import type { FsEntry } from "@shared/ipc-contract";

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/** 1024-based, like Finder's list view used to be: "0 B", "1.5 KB", "12.3 MB", "2.04 GB", "1.10 TB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  // Two decimals from GB up, where 0.1 is a lot of bytes.
  return `${value.toFixed(unit >= 3 ? 2 : 1)} ${UNITS[unit]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

/** "5 s", "2 min", "1 h 5 min"; rounded up so "0 s" never shows while something is still running. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 60) return `${s} s`;
  const minutes = Math.ceil(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const DAY = 24 * 60 * 60 * 1000;

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function fmt(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, f);
  }
  return f;
}

/**
 * Finder-style modified date: "Today, 14:05", "Yesterday, 09:12", "12 Mar" (this
 * year) or "12 Mar 2023". 0 (unknown, some FTP servers) shows "—".
 */
export function formatModified(mtime: number, now: number = Date.now(), locale?: string): string {
  if (!mtime || !Number.isFinite(mtime)) return "—";
  const time = fmt(locale, { hour: "2-digit", minute: "2-digit" }).format(mtime);
  const today = startOfDay(now);
  if (mtime >= today && mtime < today + DAY) return `Today, ${time}`;
  if (mtime >= today - DAY && mtime < today) return `Yesterday, ${time}`;
  const sameYear = new Date(mtime).getFullYear() === new Date(now).getFullYear();
  return fmt(
    locale,
    sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" },
  ).format(mtime);
}

/** Full date and time, for a tooltip. */
export function formatFullDate(mtime: number, locale?: string): string {
  if (!mtime || !Number.isFinite(mtime)) return "Unknown";
  return fmt(locale, { dateStyle: "medium", timeStyle: "short" }).format(mtime);
}

const KINDS: Record<string, string> = {
  txt: "Plain Text",
  md: "Markdown",
  log: "Log File",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  xml: "XML",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript",
  jsx: "JavaScript",
  py: "Python",
  rb: "Ruby",
  go: "Go",
  rs: "Rust",
  java: "Java",
  c: "C Source",
  h: "C Header",
  cpp: "C++ Source",
  sh: "Shell Script",
  zsh: "Shell Script",
  bash: "Shell Script",
  conf: "Configuration",
  cfg: "Configuration",
  ini: "Configuration",
  env: "Environment",
  sql: "SQL",
  csv: "CSV",
  pdf: "PDF Document",
  png: "PNG Image",
  jpg: "JPEG Image",
  jpeg: "JPEG Image",
  gif: "GIF Image",
  svg: "SVG Image",
  webp: "WebP Image",
  zip: "ZIP Archive",
  gz: "Gzip Archive",
  tgz: "Gzip Archive",
  tar: "Tar Archive",
  bz2: "Bzip2 Archive",
  xz: "XZ Archive",
  "7z": "7-Zip Archive",
  dmg: "Disk Image",
  iso: "Disk Image",
  mp3: "MP3 Audio",
  wav: "WAV Audio",
  mp4: "MPEG-4 Video",
  mov: "QuickTime Movie",
  pem: "Certificate",
  crt: "Certificate",
  key: "Key File",
  pub: "Public Key",
};

/** Lower-case extension without the dot, or "" (dotfiles like ".bashrc" have none). */
export function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** "Folder", "Alias", a known type such as "PNG Image", "<EXT> File" or "Document". */
export function kindOf(entry: Pick<FsEntry, "name" | "isDir" | "symlink">): string {
  if (entry.isDir) return "Folder";
  if (entry.symlink) return "Alias";
  const ext = extensionOf(entry.name);
  if (!ext) return "Document";
  return KINDS[ext] ?? `${ext.toUpperCase()} File`;
}
