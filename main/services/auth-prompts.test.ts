import { EventEmitter } from "events";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { AuthPromptRegistry, SIGN_IN_CANCELLED } from "./auth-prompts.js";

class FakeWindow extends EventEmitter {
  sent: { channel: string; payload: any }[] = [];
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

const request = {
  sessionLabel: "deploy@web-1",
  title: "",
  instructions: "",
  prompts: [{ prompt: "Verification code:", echo: false }],
};

let n = 0;
const registry = () => new AuthPromptRegistry(1000, () => `p${++n}`);

afterEach(() => vi.useRealTimers());

describe("AuthPromptRegistry", () => {
  it("sends auth:prompt to the one window and resolves with its answers", async () => {
    const reg = registry();
    const win = new FakeWindow(7);
    const answer = reg.ask(win, request);
    expect(win.sent).toHaveLength(1);
    const { channel, payload } = win.sent[0];
    expect(channel).toBe("auth:prompt");
    expect(payload).toMatchObject({ sessionLabel: "deploy@web-1", prompts: request.prompts });
    reg.respond(7, { promptId: payload.promptId, answers: ["123456"], remember: true });
    await expect(answer).resolves.toEqual({ answers: ["123456"], remember: true });
    expect(reg.size).toBe(0);
    // Its listeners are gone too.
    expect(win.listenerCount("destroyed")).toBe(0);
  });

  it("only accepts the answer from the window the prompt was sent to", async () => {
    const reg = registry();
    const win = new FakeWindow(1);
    const answer = reg.ask(win, request);
    const { promptId } = win.sent[0].payload;
    expect(() => reg.respond(2, { promptId, answers: ["x"] })).toThrow(/another window/);
    expect(reg.size).toBe(1);
    reg.respond(1, { promptId, answers: ["ok"] });
    await expect(answer).resolves.toEqual({ answers: ["ok"], remember: false });
  });

  it("cancel (answers: null) rejects with Sign-in cancelled; a second answer is refused", async () => {
    const reg = registry();
    const win = new FakeWindow(1);
    const answer = reg.ask(win, request);
    const { promptId } = win.sent[0].payload;
    reg.respond(1, { promptId, answers: null });
    await expect(answer).rejects.toThrow(SIGN_IN_CANCELLED);
    expect(() => reg.respond(1, { promptId, answers: ["late"] })).toThrow(/no longer waiting/);
  });

  it("refuses the wrong number of answers and keeps waiting", async () => {
    const reg = registry();
    const win = new FakeWindow(1);
    const answer = reg.ask(win, { ...request, prompts: [...request.prompts, { prompt: "PIN:", echo: false }] });
    const { promptId } = win.sent[0].payload;
    expect(() => reg.respond(1, { promptId, answers: ["one"] })).toThrow(/Expected 2/);
    reg.respond(1, { promptId, answers: ["one", "two"] });
    await expect(answer).resolves.toMatchObject({ answers: ["one", "two"] });
  });

  it("rejects pending prompts when their window is closed, reloads or crashes", async () => {
    const reg = registry();
    const closed = new FakeWindow(1);
    const reloaded = new FakeWindow(2);
    const crashed = new FakeWindow(3);
    const a = reg.ask(closed, request);
    const b = reg.ask(reloaded, request);
    const c = reg.ask(crashed, request);
    reloaded.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true }); // in-page: ignored
    expect(reg.size).toBe(3);
    closed.emit("destroyed");
    reloaded.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    crashed.emit("render-process-gone", {}, { reason: "crashed" });
    await expect(a).rejects.toThrow(SIGN_IN_CANCELLED);
    await expect(b).rejects.toThrow(SIGN_IN_CANCELLED);
    await expect(c).rejects.toThrow(SIGN_IN_CANCELLED);
    expect(reg.size).toBe(0);
  });

  it("times out", async () => {
    vi.useFakeTimers();
    const reg = registry();
    const answer = reg.ask(new FakeWindow(1), request);
    const assertion = expect(answer).rejects.toThrow(/timed out/);
    vi.advanceTimersByTime(1000);
    await assertion;
    expect(reg.size).toBe(0);
  });

  it("rejects at once with no window, or a closed one", async () => {
    const reg = registry();
    await expect(reg.ask(null, request)).rejects.toThrow(SIGN_IN_CANCELLED);
    const win = new FakeWindow(1);
    win.destroyed = true;
    await expect(reg.ask(win, request)).rejects.toThrow(SIGN_IN_CANCELLED);
    expect(win.sent).toHaveLength(0);
  });

  it("cancelAll rejects everything waiting", async () => {
    const reg = registry();
    const a = reg.ask(new FakeWindow(1), request);
    const b = reg.ask(new FakeWindow(2), request);
    reg.cancelAll();
    await expect(a).rejects.toThrow(SIGN_IN_CANCELLED);
    await expect(b).rejects.toThrow(SIGN_IN_CANCELLED);
  });
});
