/**
 * Lightweight reachability check for the connection-manager's health dot: a
 * plain TCP connect to host:port with a short timeout. Never sends
 * credentials or performs a protocol handshake — just proves a socket opens.
 *
 * Every connection card asks for one when it scrolls into view, so probes are
 * pooled (MAX_CONCURRENT_PROBES) and names are resolved with c-ares
 * (dns.promises.Resolver) rather than `socket.connect(host)`, whose
 * getaddrinfo runs on libuv's 4-thread pool and would stall file-system work
 * (store reads) behind slow DNS. Names c-ares can't answer — mDNS `.local`,
 * single-label and hosts-file names — fall back to the system lookup.
 */
import { promises as dns } from "dns";
import { isIP, Socket } from "net";

import { createLimiter } from "./promise-pool.js";

const DEFAULT_TIMEOUT_MS = 2500;
const DNS_TIMEOUT_MS = 1500;
const MAX_CONCURRENT_PROBES = 8;

const limit = createLimiter(MAX_CONCURRENT_PROBES);

export interface AddressResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  lookup(host: string): Promise<string>;
}

let defaultResolver: AddressResolver | null = null;

function systemResolver(): AddressResolver {
  if (defaultResolver) return defaultResolver;
  const resolver = new dns.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
  defaultResolver = {
    resolve4: (host) => resolver.resolve4(host),
    resolve6: (host) => resolver.resolve6(host),
    lookup: async (host) => (await dns.lookup(host)).address,
  };
  return defaultResolver;
}

/** Names only the system resolver knows: mDNS, single-label (search domains, /etc/hosts) and localhost. */
function needsSystemLookup(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".local") || !name.includes(".");
}

/** An address to connect to for `host`: itself when it's an IP, else the first A/AAAA answer. */
export async function resolveAddress(host: string, resolver: AddressResolver = systemResolver()): Promise<string> {
  if (isIP(host)) return host;
  if (needsSystemLookup(host)) return resolver.lookup(host);
  const first = (p: Promise<string[]>) =>
    p.then((list) => {
      if (list.length === 0) throw new Error("no records");
      return list[0];
    });
  try {
    // Whichever family answers with a record first wins.
    return await Promise.any([first(resolver.resolve4(host)), first(resolver.resolve6(host))]);
  } catch {
    // Not in public DNS (a hosts-file entry, a VPN's split DNS c-ares doesn't see): ask the system.
    return resolver.lookup(host);
  }
}

function connect(address: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;

    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, address);
  });
}

export function checkReachable(
  host: string,
  port: number,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolver?: AddressResolver,
): Promise<boolean> {
  return limit(async () => {
    let address: string;
    try {
      address = await resolveAddress(host, resolver);
    } catch {
      return false;
    }
    return connect(address, port, timeoutMs);
  });
}
