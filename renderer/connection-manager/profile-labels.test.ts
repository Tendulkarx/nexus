import { describe, expect, it } from "vitest";
import { connectionAddress } from "./profile-labels";

describe("connectionAddress", () => {
  it("shows a username when present and brackets IPv6 hosts", () => {
    expect(connectionAddress({ protocol: "ssh", host: "2001:db8::1", port: 22, username: "admin" })).toBe(
      "admin@[2001:db8::1]:22",
    );
    expect(connectionAddress({ protocol: "vnc", host: "[::1]", port: 5900, username: "" })).toBe("[::1]:5900");
  });

  it("shows a serial device and baud rate instead of a network address", () => {
    expect(connectionAddress({ protocol: "serial", host: "/dev/cu.usb", port: 115200, username: "" })).toBe(
      "/dev/cu.usb · 115200 baud",
    );
  });
});
