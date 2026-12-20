/**
 * Clickable links in terminal output (@xterm/addon-web-links). A link opens
 * only on ⌘-click, so a plain click or drag still selects text, and only
 * http(s) links are passed to window.open (main's setWindowOpenHandler sends
 * them to the default browser and denies anything else). Pure, so it is unit
 * tested (terminal-links.test.ts).
 */

/** True for an absolute http: or https: URL. */
export function isOpenableLink(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Whether a click on a link should open it: ⌘-click only. */
export function shouldOpenLink(event: Pick<MouseEvent, "metaKey">, uri: string): boolean {
  return event.metaKey && isOpenableLink(uri);
}
