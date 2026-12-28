import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { EditorDocument } from "./document-store";
import { EditorTabs, editorPanelId, editorTabId, tabKeyAction } from "./editor-tabs";

describe("editor tab keys", () => {
  const ids = [4, 7, 9];
  it.each([
    ["ArrowRight", 7, { kind: "select", id: 9 }],
    ["ArrowRight", 9, { kind: "select", id: 4 }],
    ["ArrowLeft", 4, { kind: "select", id: 9 }],
    ["Home", 9, { kind: "select", id: 4 }],
    ["End", 4, { kind: "select", id: 9 }],
    ["Delete", 7, { kind: "close" }],
    ["Backspace", 7, { kind: "close" }],
    ["Enter", 7, null], // the button's own click
    ["ArrowDown", 7, null],
  ])("%s on tab %i", (key, current, expected) => {
    expect(tabKeyAction(ids, current, key)).toEqual(expected);
  });
});

describe("EditorTabs", () => {
  const doc = (id: number, name: string, dirty = false): EditorDocument => ({
    id,
    sessionId: "s",
    path: `/${name}`,
    name,
    phase: { kind: "ready" },
    dirty,
    busy: null,
    error: null,
    conflict: null,
    reveal: null,
    revision: 1,
  });
  const html = renderToStaticMarkup(
    createElement(EditorTabs, {
      documents: [doc(1, "a.txt"), doc(2, "b.txt", true)],
      activeId: 2,
      idPrefix: "x",
      onSelect: vi.fn(),
      onClose: vi.fn(),
      onTabBlur: vi.fn(),
    }),
  );
  const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g)!;

  it("is a named tablist with one tab stop, on the selected tab", () => {
    expect(html).toContain('role="tablist" aria-label="Open files"');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toMatch(/aria-selected="false".*tabindex="-1"/i);
    expect(tabs[1]).toMatch(/aria-selected="true".*tabindex="0"/i);
  });

  it("ties the selected tab to the panel, and says what is unsaved", () => {
    expect(tabs[1]).toContain(`id="${editorTabId("x", 2)}"`);
    expect(tabs[1]).toContain(`aria-controls="${editorPanelId("x")}"`);
    expect(tabs[0]).not.toContain("aria-controls");
    expect(html.match(/aria-label="Unsaved changes"/g)).toHaveLength(1);
  });
});
