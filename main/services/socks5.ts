/**
 * SOCKS5 handshake parsing for dynamic (-D) port forwards (RFC 1928). Pure:
 * each parser takes the bytes received so far and says whether more are
 * needed, what to reply, and how many bytes the message used — the socket
 * side lives in port-forward-manager.ts.
 *
 * Supported: the "no authentication" method, the CONNECT command, and IPv4,
 * domain-name and IPv6 destinations. Anything else gets the RFC's error reply
 * (no acceptable methods, command not supported, address type not supported).
 */

export const SOCKS_VERSION = 0x05;
export const METHOD_NO_AUTH = 0x00;
export const METHOD_NONE_ACCEPTABLE = 0xff;

export const CMD_CONNECT = 0x01;

export const ATYP_IPV4 = 0x01;
export const ATYP_DOMAIN = 0x03;
export const ATYP_IPV6 = 0x04;

/** RFC 1928 §6 reply codes. */
export const Reply = {
  succeeded: 0x00,
  generalFailure: 0x01,
  notAllowed: 0x02,
  networkUnreachable: 0x03,
  hostUnreachable: 0x04,
  connectionRefused: 0x05,
  ttlExpired: 0x06,
  commandNotSupported: 0x07,
  addressTypeNotSupported: 0x08,
} as const;
export type ReplyCode = (typeof Reply)[keyof typeof Reply];

export type GreetingResult =
  | { status: "incomplete" }
  /** reply: what to send before closing (null: not a SOCKS5 client, just close). */
  | { status: "error"; reply: Buffer | null; reason: string }
  | { status: "ok"; reply: Buffer; consumed: number };

export type RequestResult =
  | { status: "incomplete" }
  | { status: "error"; reply: Buffer; reason: string }
  | { status: "ok"; host: string; port: number; consumed: number };

/** The client's method-selection message: VER NMETHODS METHODS… */
export function parseGreeting(buf: Buffer): GreetingResult {
  if (buf.length < 1) return { status: "incomplete" };
  if (buf[0] !== SOCKS_VERSION) {
    // A SOCKS4 or HTTP client wouldn't understand a version-5 reply.
    return { status: "error", reply: null, reason: `Not a SOCKS5 client (version byte ${buf[0]})` };
  }
  if (buf.length < 2) return { status: "incomplete" };
  const count = buf[1];
  if (buf.length < 2 + count) return { status: "incomplete" };
  const methods = buf.subarray(2, 2 + count);
  if (!methods.includes(METHOD_NO_AUTH)) {
    return {
      status: "error",
      reply: Buffer.from([SOCKS_VERSION, METHOD_NONE_ACCEPTABLE]),
      reason: 'The client offered no authentication method this proxy supports (only "no authentication")',
    };
  }
  return { status: "ok", reply: Buffer.from([SOCKS_VERSION, METHOD_NO_AUTH]), consumed: 2 + count };
}

/** A reply message: VER REP RSV ATYP BND.ADDR BND.PORT, with the bound address given as 0.0.0.0:0. */
export function buildReply(code: ReplyCode): Buffer {
  return Buffer.from([SOCKS_VERSION, code, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}

function formatIpv6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(":");
}

function requestError(code: ReplyCode, reason: string): RequestResult {
  return { status: "error", reply: buildReply(code), reason };
}

/** The client's request: VER CMD RSV ATYP DST.ADDR DST.PORT. */
export function parseRequest(buf: Buffer): RequestResult {
  if (buf.length < 1) return { status: "incomplete" };
  if (buf[0] !== SOCKS_VERSION) return requestError(Reply.generalFailure, `Bad SOCKS version ${buf[0]} in request`);
  if (buf.length < 2) return { status: "incomplete" };
  if (buf[1] !== CMD_CONNECT) {
    return requestError(Reply.commandNotSupported, `SOCKS command ${buf[1]} isn't supported (only CONNECT)`);
  }
  if (buf.length < 4) return { status: "incomplete" };

  const atyp = buf[3];
  let host: string;
  let addrEnd: number;
  if (atyp === ATYP_IPV4) {
    addrEnd = 4 + 4;
    if (buf.length < addrEnd + 2) return { status: "incomplete" };
    host = Array.from(buf.subarray(4, addrEnd)).join(".");
  } else if (atyp === ATYP_IPV6) {
    addrEnd = 4 + 16;
    if (buf.length < addrEnd + 2) return { status: "incomplete" };
    host = formatIpv6(buf.subarray(4, addrEnd));
  } else if (atyp === ATYP_DOMAIN) {
    if (buf.length < 5) return { status: "incomplete" };
    const length = buf[4];
    addrEnd = 5 + length;
    if (buf.length < addrEnd + 2) return { status: "incomplete" };
    host = buf.subarray(5, addrEnd).toString("utf8");
    if (!host || [...host].some((ch) => ch.charCodeAt(0) < 0x21 || ch.charCodeAt(0) === 0x7f)) {
      return requestError(Reply.generalFailure, "The requested host name is empty or has spaces or control characters");
    }
  } else {
    return requestError(Reply.addressTypeNotSupported, `SOCKS address type ${atyp} isn't supported`);
  }

  const port = buf.readUInt16BE(addrEnd);
  if (port === 0) return requestError(Reply.generalFailure, "The requested port is 0");
  return { status: "ok", host, port, consumed: addrEnd + 2 };
}

/**
 * The reply for a failed forwardOut. ssh2 reports a refused channel open
 * with the server's reason code (RFC 4254 §5.1) and its description.
 */
export function replyForForwardError(err: unknown): ReplyCode {
  const reason = (err as { reason?: unknown })?.reason;
  const message = err instanceof Error ? err.message : String(err);
  if (reason === 1 || /prohibited/i.test(message)) return Reply.notAllowed;
  if (/refused/i.test(message)) return Reply.connectionRefused;
  if (/network.*unreachable/i.test(message)) return Reply.networkUnreachable;
  if (/unreachable|no route|resolve|not known|getaddrinfo|timed out/i.test(message)) return Reply.hostUnreachable;
  if (reason === 2) return Reply.hostUnreachable; // CONNECT_FAILED without a more specific description
  return Reply.generalFailure;
}
