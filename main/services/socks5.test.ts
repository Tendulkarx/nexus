import { describe, expect, it } from "vitest";

import { buildReply, parseGreeting, parseRequest, Reply, replyForForwardError } from "./socks5.js";

const b = (...bytes: number[]) => Buffer.from(bytes);

describe("parseGreeting", () => {
  it("picks 'no authentication' when offered, and says how many bytes it used", () => {
    expect(parseGreeting(b(5, 2, 2, 0, 0xaa))).toEqual({ status: "ok", reply: b(5, 0), consumed: 4 });
  });

  it("waits for the rest of a partial greeting", () => {
    expect(parseGreeting(b())).toEqual({ status: "incomplete" });
    expect(parseGreeting(b(5))).toEqual({ status: "incomplete" });
    expect(parseGreeting(b(5, 3, 0))).toEqual({ status: "incomplete" });
  });

  it("answers 'no acceptable methods' (0xFF) when only username/password or GSSAPI is offered", () => {
    const result = parseGreeting(b(5, 2, 1, 2));
    expect(result).toMatchObject({ status: "error", reply: b(5, 0xff) });
  });

  it("closes without a reply for a client that isn't SOCKS5 (SOCKS4, HTTP)", () => {
    expect(parseGreeting(b(4, 1, 0, 80))).toMatchObject({ status: "error", reply: null });
    expect(parseGreeting(Buffer.from("GET / HTTP/1.1"))).toMatchObject({ status: "error", reply: null });
  });
});

describe("parseRequest", () => {
  it("parses an IPv4 CONNECT", () => {
    expect(parseRequest(b(5, 1, 0, 1, 10, 0, 0, 7, 0x1f, 0x90))).toEqual({
      status: "ok",
      host: "10.0.0.7",
      port: 8080,
      consumed: 10,
    });
  });

  it("parses a domain-name CONNECT, leaving following bytes unconsumed", () => {
    const name = Buffer.from("example.com");
    const buf = Buffer.concat([b(5, 1, 0, 3, name.length), name, b(1, 0xbb), Buffer.from("GET")]);
    expect(parseRequest(buf)).toEqual({ status: "ok", host: "example.com", port: 443, consumed: 5 + name.length + 2 });
  });

  it("parses an IPv6 CONNECT", () => {
    const addr = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    expect(parseRequest(b(5, 1, 0, 4, ...addr, 0, 22))).toMatchObject({
      status: "ok",
      host: "2001:db8:0:0:0:0:0:1",
      port: 22,
    });
  });

  it("waits for a request split across packets, at every boundary", () => {
    const full = Buffer.concat([b(5, 1, 0, 3, 4), Buffer.from("host"), b(0, 80)]);
    for (let i = 0; i < full.length; i++) expect(parseRequest(full.subarray(0, i))).toEqual({ status: "incomplete" });
    expect(parseRequest(full)).toMatchObject({ status: "ok", host: "host", port: 80 });
  });

  it("refuses BIND and UDP ASSOCIATE with 'command not supported'", () => {
    expect(parseRequest(b(5, 2, 0, 1, 1, 2, 3, 4, 0, 80))).toMatchObject({
      status: "error",
      reply: buildReply(Reply.commandNotSupported),
    });
    expect(parseRequest(b(5, 3))).toMatchObject({ status: "error", reply: buildReply(Reply.commandNotSupported) });
  });

  it("refuses unknown address types with 'address type not supported'", () => {
    expect(parseRequest(b(5, 1, 0, 9, 0, 0))).toMatchObject({
      status: "error",
      reply: buildReply(Reply.addressTypeNotSupported),
    });
  });

  it("refuses a bad version, port 0, and empty or control-character host names", () => {
    expect(parseRequest(b(4, 1, 0, 1, 1, 1, 1, 1, 0, 80))).toMatchObject({
      status: "error",
      reply: buildReply(Reply.generalFailure),
    });
    expect(parseRequest(b(5, 1, 0, 1, 1, 1, 1, 1, 0, 0))).toMatchObject({ status: "error" });
    expect(parseRequest(b(5, 1, 0, 3, 0, 0, 80))).toMatchObject({ status: "error" });
    expect(parseRequest(Buffer.concat([b(5, 1, 0, 3, 3), Buffer.from("a\nb"), b(0, 80)]))).toMatchObject({
      status: "error",
    });
  });
});

describe("buildReply / replyForForwardError", () => {
  it("builds VER REP RSV ATYP(IPv4) 0.0.0.0:0", () => {
    expect(buildReply(Reply.succeeded)).toEqual(b(5, 0, 0, 1, 0, 0, 0, 0, 0, 0));
  });

  it("maps the server's channel-open failures to SOCKS reply codes", () => {
    const err = (message: string, reason?: number) => Object.assign(new Error(message), { reason });
    expect(replyForForwardError(err("(SSH) Channel open failure: administratively prohibited", 1))).toBe(
      Reply.notAllowed,
    );
    expect(replyForForwardError(err("(SSH) Channel open failure: Connection refused", 2))).toBe(
      Reply.connectionRefused,
    );
    expect(replyForForwardError(err("(SSH) Channel open failure: Network is unreachable", 2))).toBe(
      Reply.networkUnreachable,
    );
    expect(replyForForwardError(err("getaddrinfo: Name or service not known", 2))).toBe(Reply.hostUnreachable);
    expect(replyForForwardError(err("open failed", 2))).toBe(Reply.hostUnreachable);
    expect(replyForForwardError(err("No response from server"))).toBe(Reply.generalFailure);
  });
});
