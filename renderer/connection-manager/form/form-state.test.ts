import { describe, it, expect } from "vitest";

import type { ConnectionProfileDTO } from "@shared/ipc-contract";
import {
  NO_FOLDER,
  connectionFormReducer,
  hasErrors,
  initialFormState,
  passwordHint,
  toConnectionInput,
  validateConnectionForm,
  visibleErrors,
  type ConnectionFormState,
} from "./form-state.js";

const saved: ConnectionProfileDTO = {
  id: "abc",
  name: "web-1",
  protocol: "ssh",
  host: "10.0.10.11",
  port: 2222,
  username: "deploy",
  authType: "key",
  privateKeyPath: "/Users/me/.ssh/id_ed25519",
  folderId: "f1",
  tags: ["prod", "web"],
  color: "#22c55e",
  hasSecret: true,
  jumpHost: { host: "bastion", port: 22, username: "jump", authType: "agent", hasSecret: false },
};

function filled(patch: Partial<ConnectionFormState> = {}): ConnectionFormState {
  const s = initialFormState();
  return { ...s, host: "web-1", signIn: { ...s.signIn, username: "deploy" }, ...patch };
}

describe("initialFormState", () => {
  it("starts a new SSH session with its default port and no folder", () => {
    const s = initialFormState();
    expect(s.protocol).toBe("ssh");
    expect(s.port).toBe("22");
    expect(s.folderId).toBe(NO_FOLDER);
  });

  it("pre-fills from a profile, never its secret, and names a duplicate", () => {
    const edit = initialFormState(saved, "edit");
    expect(edit).toMatchObject({ name: "web-1", port: "2222", folderId: "f1", tags: "prod, web", jumpEnabled: true });
    expect(edit.signIn.secret).toBe("");
    expect(initialFormState(saved, "duplicate").name).toBe("web-1 Copy");
  });
});

describe("connectionFormReducer", () => {
  it("follows the default port when the protocol changes, unless the user typed one", () => {
    let s = connectionFormReducer(initialFormState(), { type: "setProtocol", protocol: "rdp" });
    expect(s.port).toBe("3389");
    s = connectionFormReducer({ ...s, port: "13389" }, { type: "setProtocol", protocol: "vnc" });
    expect(s.port).toBe("13389");
  });

  it("clears the host and port when switching to or from serial", () => {
    const s = connectionFormReducer(filled(), { type: "setProtocol", protocol: "serial" });
    expect(s.host).toBe("");
    expect(s.port).toBe("115200");
  });

  it("updates the sign-in sections separately", () => {
    let s = connectionFormReducer(initialFormState(), { type: "setSignIn", patch: { authType: "agent" } });
    s = connectionFormReducer(s, { type: "setJumpSignIn", patch: { username: "jump" } });
    expect(s.signIn.authType).toBe("agent");
    expect(s.jumpSignIn.username).toBe("jump");
    expect(s.jumpSignIn.authType).toBe("password");
  });
});

describe("passwordHint", () => {
  it("explains where optional passwords are requested for each sign-in flow", () => {
    expect(passwordHint("telnet")).toMatch(/terminal if requested/);
    expect(passwordHint("vnc")).toMatch(/if the server requires/);
    expect(passwordHint("ftp")).toMatch(/asked each time/);
    expect(passwordHint("ssh")).toMatch(/asked each time/);
  });
});

describe("validateConnectionForm", () => {
  it("requires a host, and a user for SSH-based protocols", () => {
    const errors = validateConnectionForm(initialFormState());
    expect(errors.host).toBeTruthy();
    expect(errors.username).toBeTruthy();
    expect(validateConnectionForm({ ...initialFormState(), protocol: "rdp", host: "win" }).username).toBeUndefined();
  });

  it("checks the port range but allows blank (the default)", () => {
    expect(validateConnectionForm(filled({ port: "0" })).port).toMatch(/1–65535/);
    expect(validateConnectionForm(filled({ port: "70000" })).port).toMatch(/1–65535/);
    expect(validateConnectionForm(filled({ port: "2x" })).port).toMatch(/number/);
    expect(validateConnectionForm(filled({ port: "" })).port).toBeUndefined();
  });

  it("requires a key file for key sign-in, but not for the SSH agent", () => {
    const s = filled();
    expect(validateConnectionForm({ ...s, signIn: { ...s.signIn, authType: "key" } }).privateKeyPath).toBeTruthy();
    expect(hasErrors(validateConnectionForm({ ...s, signIn: { ...s.signIn, authType: "agent" } }))).toBe(false);
  });

  it("checks the jump host only when it's on", () => {
    expect(hasErrors(validateConnectionForm(filled({ jumpEnabled: false })))).toBe(false);
    const errors = validateConnectionForm(filled({ jumpEnabled: true }));
    expect(errors.jumpHost).toBeTruthy();
    expect(errors.jumpUsername).toBeTruthy();
  });

  it("asks serial profiles for a device", () => {
    const s = connectionFormReducer(initialFormState(), { type: "setProtocol", protocol: "serial" });
    expect(validateConnectionForm(s)).toEqual({ host: "Choose a device" });
  });

  it("shows only port problems before the first save", () => {
    const errors = validateConnectionForm({ ...initialFormState(), port: "99999" });
    expect(visibleErrors(errors, false)).toEqual({ port: "Port must be 1–65535" });
    expect(visibleErrors(errors, true).host).toBeTruthy();
  });
});

describe("toConnectionInput", () => {
  it("maps the no-folder sentinel to null and splits tags", () => {
    const input = toConnectionInput(filled({ tags: " a, ,b " }));
    expect(input.folderId).toBeNull();
    expect(input.tags).toEqual(["a", "b"]);
    expect(input.name).toBe("web-1");
  });

  it("round-trips an edited profile", () => {
    const input = toConnectionInput(initialFormState(saved, "edit"));
    expect(input).toMatchObject({
      name: "web-1",
      protocol: "ssh",
      host: "10.0.10.11",
      port: 2222,
      username: "deploy",
      authType: "key",
      privateKeyPath: "/Users/me/.ssh/id_ed25519",
      folderId: "f1",
      color: "#22c55e",
      secret: undefined,
      jumpHost: { host: "bastion", port: 22, username: "jump", authType: "agent", secret: null, privateKeyPath: null },
    });
  });

  it("sends no key path or secret for the SSH agent", () => {
    const s = filled();
    const input = toConnectionInput({
      ...s,
      signIn: { ...s.signIn, authType: "agent", secret: "old", privateKeyPath: "/k" },
    });
    expect(input.authType).toBe("agent");
    expect(input.privateKeyPath).toBeNull();
    expect(input.secret).toBeNull();
  });

  it("forces password sign-in and drops SSH-only options on other protocols", () => {
    const s = filled({
      protocol: "rdp",
      agentForward: true,
      x11Forward: true,
      onConnectCommand: "ls",
      jumpEnabled: true,
    });
    const input = toConnectionInput({ ...s, signIn: { ...s.signIn, authType: "key", secret: "pw" } });
    expect(input).toMatchObject({
      authType: "password",
      privateKeyPath: null,
      secret: "pw",
      agentForward: false,
      x11Forward: false,
      onConnectCommand: null,
      jumpHost: null,
      defaultRemotePath: null,
    });
  });

  it("names a serial profile after its device and sends no user or secret", () => {
    let s = connectionFormReducer(initialFormState(), { type: "setProtocol", protocol: "serial" });
    s = { ...s, host: "/dev/cu.usbserial-1410", port: "9600" };
    s = connectionFormReducer(s, { type: "setSignIn", patch: { username: "x", secret: "y" } });
    expect(toConnectionInput(s)).toMatchObject({
      name: "usbserial-1410",
      port: 9600,
      username: "",
      secret: undefined,
    });
  });
});
