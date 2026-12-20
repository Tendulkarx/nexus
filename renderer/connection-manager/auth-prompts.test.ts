import { describe, it, expect } from "vitest";

import type { AuthPromptEvent } from "@shared/ipc-contract";
import {
  authPromptMessage,
  authPromptTitle,
  buildAuthResponse,
  canRememberAnswer,
  enqueuePrompt,
  promptLabel,
  removePrompt,
} from "./auth-prompts.js";

const password: AuthPromptEvent = {
  promptId: "p1",
  sessionLabel: "deploy@web-1",
  title: "",
  instructions: "",
  prompts: [{ prompt: "Password: ", echo: false }],
};
const mfa: AuthPromptEvent = {
  promptId: "p2",
  sessionLabel: "deploy@web-1",
  title: "Duo two-factor",
  instructions: "Enter a passcode or 1 for a push.",
  prompts: [
    { prompt: "Username: ", echo: true },
    { prompt: "Passcode: ", echo: false },
  ],
};

describe("auth prompt queue", () => {
  it("queues prompts in arrival order and ignores duplicates", () => {
    let q = enqueuePrompt([], password);
    q = enqueuePrompt(q, mfa);
    q = enqueuePrompt(q, password);
    expect(q.map((p) => p.promptId)).toEqual(["p1", "p2"]);
    expect(removePrompt(q, "p1").map((p) => p.promptId)).toEqual(["p2"]);
  });
});

describe("auth prompt wording", () => {
  it("titles the dialog with the account", () => {
    expect(authPromptTitle(password)).toBe("Sign in to deploy@web-1");
  });

  it("joins the server's title and instructions", () => {
    expect(authPromptMessage(mfa)).toBe("Duo two-factor\nEnter a passcode or 1 for a push.");
    expect(authPromptMessage(password)).toBe("");
  });

  it("drops the trailing colon from field labels", () => {
    expect(promptLabel("Verification code: ")).toBe("Verification code");
    expect(promptLabel("  ")).toBe("Response");
  });
});

describe("auth prompt responses", () => {
  it("offers Remember only for a lone hidden prompt", () => {
    expect(canRememberAnswer(password)).toBe(true);
    expect(canRememberAnswer(mfa)).toBe(false);
    expect(canRememberAnswer({ ...password, prompts: [{ prompt: "Code: ", echo: true }] })).toBe(false);
  });

  it("sends null answers to cancel", () => {
    expect(buildAuthResponse(mfa, null, false)).toEqual({ promptId: "p2", answers: null });
  });

  it("sends one answer per prompt, and remember only when allowed", () => {
    expect(buildAuthResponse(password, ["hunter2"], true)).toEqual({
      promptId: "p1",
      answers: ["hunter2"],
      remember: true,
    });
    expect(buildAuthResponse(mfa, ["deploy"], true)).toEqual({ promptId: "p2", answers: ["deploy", ""] });
  });
});
