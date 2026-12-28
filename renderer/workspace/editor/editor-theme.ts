/** CodeMirror look and language lookup shared by the editor and the diff views (sync diff, Diff tool). */
import { HighlightStyle } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { lazyLanguage } from "../files/codemirror-languages";

/**
 * The CodeMirror language for a file name (see language-key.ts), or null for
 * plain text. The language package itself loads on demand
 * (codemirror-languages.ts); the extension returned here is usable at once.
 */
export function languageExtension(filename: string): Extension | null {
  return lazyLanguage(filename);
}

export const nexusHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.modifier, t.self], color: "var(--cm-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--cm-string)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--cm-comment)", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--cm-number)" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName)],
    color: "var(--cm-function)",
  },
  { tag: [t.propertyName, t.attributeName], color: "var(--cm-property)" },
  { tag: [t.className, t.typeName], color: "var(--cm-type)" },
  { tag: t.tagName, color: "var(--cm-tag)" },
  { tag: [t.punctuation, t.bracket, t.angleBracket, t.operator], color: "var(--color-tertiary)" },
  { tag: t.heading, color: "var(--cm-function)", fontWeight: "600" },
  { tag: t.link, color: "var(--cm-tag)", textDecoration: "underline" },
  { tag: [t.meta, t.processingInstruction], color: "var(--color-quaternary)" },
  { tag: t.invalid, color: "var(--color-support-red)" },
]);

export const editorTheme = EditorView.theme({
  "&": {
    color: "var(--color-primary)",
    backgroundColor: "transparent",
    height: "100%",
    fontSize: "0.75rem",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-content": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, monospace",
    padding: "8px 0",
    caretColor: "var(--color-primary)",
  },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "1.625" },
  ".cm-gutters": {
    backgroundColor: "var(--color-control-subtle)",
    color: "var(--color-tertiary)",
    border: "none",
    borderRight: "1px solid var(--color-separator)",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--color-control)" },
  ".cm-activeLine": { backgroundColor: "var(--color-control-subtle)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "color-mix(in oklab, var(--color-accent) 30%, transparent)",
  },
  ".cm-cursor": { borderLeftColor: "var(--color-primary)" },
});
