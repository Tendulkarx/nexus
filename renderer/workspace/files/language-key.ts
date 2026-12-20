/**
 * Which CodeMirror language a file gets, from its name alone (quick edit
 * never has a chance to sniff shebangs/MIME types server-side). Covers the
 * common sysadmin/dev file types rather than every possible language; null
 * means plain text. Pure, so it's tested without loading any language.
 */
export type LanguageKey =
  | "dockerfile"
  | "nginx"
  | "shell"
  | "python"
  | "json"
  | "yaml"
  | "javascript"
  | "jsx"
  | "typescript"
  | "tsx"
  | "markdown"
  | "sql"
  | "xml"
  | "html"
  | "toml"
  | "properties";

export function languageKey(filename: string): LanguageKey | null {
  const name = filename.toLowerCase();
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";

  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
  if (name.includes("nginx") && ext === "conf") return "nginx";

  switch (ext) {
    case "sh":
    case "bash":
    case "zsh":
    case "bashrc":
    case "zshrc":
    case "profile":
      return "shell";
    case "py":
    case "pyw":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "yml":
    case "yaml":
      return "yaml";
    case "js":
    case "mjs":
    case "cjs":
      return "javascript";
    case "jsx":
      return "jsx";
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "tsx":
      return "tsx";
    case "md":
    case "markdown":
      return "markdown";
    case "sql":
      return "sql";
    case "xml":
    case "xsl":
    case "xsd":
    case "svg":
    case "plist":
      return "xml";
    case "html":
    case "htm":
      return "html";
    case "toml":
      return "toml";
    case "ini":
    case "cfg":
    case "properties":
    case "env":
    case "conf":
      return "properties";
    default:
      return null;
  }
}
