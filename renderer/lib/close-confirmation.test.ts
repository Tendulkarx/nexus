import { describe, it, expect } from "vitest";

import {
  closeSessionPrompt,
  closeTabsPrompt,
  closeTerminalPrompt,
  disconnectSessionPrompt,
  sessionLabel,
} from "./close-confirmation.js";

const web = { name: "Web 1", username: "deploy", host: "web-1", protocol: "ssh" as const };
const db = { name: "DB", username: "root", host: "db-1", protocol: "ssh" as const };
const local = { name: "zsh", username: "", host: "", protocol: "local" as const };

describe("sessionLabel", () => {
  it("names a session user@host, or by host or name when that's all there is", () => {
    expect(sessionLabel(web)).toBe("deploy@web-1");
    expect(sessionLabel({ ...web, username: "" })).toBe("web-1");
    expect(sessionLabel({ ...web, username: "", host: "" })).toBe("Web 1");
    expect(sessionLabel(local)).toBe("zsh");
  });
});

describe("close prompts", () => {
  it("asks before closing a live session", () => {
    expect(closeSessionPrompt(web)).toEqual({
      title: "Close deploy@web-1?",
      description: "The connection will be closed.",
      confirmLabel: "Close",
    });
    expect(closeSessionPrompt(local).description).toBe("The shell will be closed.");
    expect(disconnectSessionPrompt(web).confirmLabel).toBe("Disconnect");
  });

  it("names the live sessions among several tabs", () => {
    expect(closeTabsPrompt([web], 3)).toEqual({
      title: "Close 3 tabs?",
      description: "The connection to deploy@web-1 will be closed.",
      confirmLabel: "Close",
    });
    expect(closeTabsPrompt([web, db], 2).description).toBe("2 live sessions will be closed: deploy@web-1, root@db-1.");
    const many = [web, db, web, db, web];
    expect(closeTabsPrompt(many, 5).description).toMatch(/and 2 more\.$/);
  });

  it("words terminal tab, tabs and pane closes", () => {
    expect(closeTerminalPrompt({ kind: "pane" }).title).toBe("Close this pane?");
    expect(closeTerminalPrompt({ kind: "tab", label: "Terminal 2", shells: 1 })).toEqual({
      title: "Close Terminal 2?",
      description: "Its shell will be closed.",
      confirmLabel: "Close",
    });
    expect(closeTerminalPrompt({ kind: "tab", label: "Terminal 2", shells: 3 }).description).toBe(
      "Its 3 shells will be closed.",
    );
    expect(closeTerminalPrompt({ kind: "tabs", count: 2, shells: 4 })).toEqual({
      title: "Close 2 terminal tabs?",
      description: "4 running shells will be closed.",
      confirmLabel: "Close",
    });
  });
});
