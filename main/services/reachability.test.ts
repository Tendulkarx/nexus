import { createServer, type Server } from "net";

import { describe, it, expect, afterEach, vi } from "vitest";

import { checkReachable, resolveAddress, type AddressResolver } from "./reachability.js";

function fakeResolver(overrides: Partial<AddressResolver> = {}): AddressResolver {
  return {
    resolve4: vi.fn(async () => [] as string[]),
    resolve6: vi.fn(async () => [] as string[]),
    lookup: vi.fn(async () => "10.9.9.9"),
    ...overrides,
  };
}

describe("resolveAddress", () => {
  it("passes IP literals straight through", async () => {
    const r = fakeResolver();
    await expect(resolveAddress("192.168.1.4", r)).resolves.toBe("192.168.1.4");
    await expect(resolveAddress("::1", r)).resolves.toBe("::1");
    expect(r.lookup).not.toHaveBeenCalled();
  });

  it("uses DNS (c-ares) for ordinary names", async () => {
    const r = fakeResolver({ resolve4: vi.fn(async () => ["93.184.216.34"]) });
    await expect(resolveAddress("example.com", r)).resolves.toBe("93.184.216.34");
    expect(r.lookup).not.toHaveBeenCalled();
  });

  it("takes an IPv6 answer when there is no A record", async () => {
    const r = fakeResolver({
      resolve4: vi.fn(async () => Promise.reject(new Error("ENODATA"))),
      resolve6: vi.fn(async () => ["2001:db8::1"]),
    });
    await expect(resolveAddress("v6only.example.com", r)).resolves.toBe("2001:db8::1");
  });

  it("falls back to the system lookup for .local, single-label and unknown names", async () => {
    const r = fakeResolver({ resolve4: vi.fn(async () => Promise.reject(new Error("ENOTFOUND"))) });
    await expect(resolveAddress("printer.local", r)).resolves.toBe("10.9.9.9");
    await expect(resolveAddress("nas", r)).resolves.toBe("10.9.9.9");
    await expect(resolveAddress("box.in-my-hosts-file.lan", r)).resolves.toBe("10.9.9.9");
    expect(r.resolve4).toHaveBeenCalledTimes(1); // only the dotted, non-.local name went to DNS
  });

  it("reports unreachable when a name doesn't resolve at all", async () => {
    const r = fakeResolver({ lookup: vi.fn(async () => Promise.reject(new Error("ENOTFOUND"))) });
    await expect(checkReachable("nowhere.invalid", 22, 500, r)).resolves.toBe(false);
  });
});

describe("checkReachable", () => {
  let server: Server | null = null;

  afterEach(() => {
    server?.close();
    server = null;
  });

  it("resolves true when a listener accepts the connection", async () => {
    server = createServer();
    const port = await new Promise<number>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve((server!.address() as { port: number }).port));
    });

    await expect(checkReachable("127.0.0.1", port)).resolves.toBe(true);
  });

  it("resolves false when the port refuses the connection", async () => {
    // Bind then immediately close to get a port that's guaranteed closed.
    const closed = createServer();
    const port = await new Promise<number>((resolve) => {
      closed.listen(0, "127.0.0.1", () => resolve((closed.address() as { port: number }).port));
    });
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    await expect(checkReachable("127.0.0.1", port)).resolves.toBe(false);
  });
});
