/**
 * CodeMirror language support loaded on demand: each language package is its
 * own chunk, fetched the first time a file of that type is opened (and cached
 * after that), so opening Quick Edit on a YAML file doesn't parse the SQL,
 * Python and HTML grammars too.
 *
 * lazyLanguage() still returns a synchronous Extension, so editors (and
 * MergeView) take it like any other: an empty compartment plus a tiny view
 * plugin that loads the language and reconfigures the compartment once it
 * arrives. The text shows uncoloured for the first frame or two.
 */
import { Compartment, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { StreamParser } from "@codemirror/language";
import { languageKey, type LanguageKey } from "./language-key";

const stream = async <T>(load: () => Promise<StreamParser<T>>): Promise<Extension> => {
  const [{ StreamLanguage }, mode] = await Promise.all([import("@codemirror/language"), load()]);
  return StreamLanguage.define(mode);
};

const LOADERS: Record<LanguageKey, () => Promise<Extension>> = {
  dockerfile: () => stream(() => import("@codemirror/legacy-modes/mode/dockerfile").then((m) => m.dockerFile)),
  nginx: () => stream(() => import("@codemirror/legacy-modes/mode/nginx").then((m) => m.nginx)),
  shell: () => stream(() => import("@codemirror/legacy-modes/mode/shell").then((m) => m.shell)),
  toml: () => stream(() => import("@codemirror/legacy-modes/mode/toml").then((m) => m.toml)),
  properties: () => stream(() => import("@codemirror/legacy-modes/mode/properties").then((m) => m.properties)),
  python: () => import("@codemirror/lang-python").then((m) => m.python()),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  yaml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  javascript: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  jsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
  typescript: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  tsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true, jsx: true })),
  markdown: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  sql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  xml: () => import("@codemirror/lang-xml").then((m) => m.xml()),
  html: () => import("@codemirror/lang-html").then((m) => m.html()),
};

const cache = new Map<LanguageKey, Promise<Extension>>();

/** The language for `key`, loading its chunk the first time. */
export function loadLanguage(key: LanguageKey): Promise<Extension> {
  let pending = cache.get(key);
  if (!pending) {
    pending = LOADERS[key]();
    // A failed chunk load (offline dev server, say) can be retried next time.
    pending.catch(() => cache.delete(key));
    cache.set(key, pending);
  }
  return pending;
}

/** A language extension for `filename` that loads itself, or null for plain text. */
export function lazyLanguage(filename: string): Extension | null {
  const key = languageKey(filename);
  if (!key) return null;
  const compartment = new Compartment();
  const loader = ViewPlugin.define((view) => {
    let destroyed = false;
    void loadLanguage(key)
      .then((lang) => {
        if (!destroyed) view.dispatch({ effects: compartment.reconfigure(lang) });
      })
      .catch(() => {
        // Stay plain text.
      });
    return {
      destroy() {
        destroyed = true;
      },
    };
  });
  return [compartment.of([]), loader];
}
