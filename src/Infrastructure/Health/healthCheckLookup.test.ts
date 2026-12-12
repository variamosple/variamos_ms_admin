import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import {
  type AddressResolver,
  createHostLookup,
  healthCheckLookup,
} from "./healthCheckLookup.js";

const errorWithCode = (code: string) =>
  Object.assign(new Error(code), { code });

const resolverOf = (
  resolve4: AddressResolver["resolve4"],
  resolve6: AddressResolver["resolve6"] = vi.fn(),
): AddressResolver => ({ resolve4, resolve6 });

describe("createHostLookup", () => {
  it("gives the IPv4 addresses of a name", async () => {
    const lookup = createHostLookup(
      resolverOf(vi.fn().mockResolvedValue(["10.0.0.7", "10.0.0.8"])),
    );

    await expect(lookup("variamos_ms_notifications")).resolves.toEqual([
      [
        { address: "10.0.0.7", family: 4 },
        { address: "10.0.0.8", family: 4 },
      ],
    ]);
  });

  it("asks for IPv6 addresses when the name has no IPv4 one", async () => {
    const resolve6 = vi.fn().mockResolvedValue(["fd00::7"]);
    const lookup = createHostLookup(
      resolverOf(
        vi.fn().mockRejectedValue(errorWithCode(dns.NODATA)),
        resolve6,
      ),
    );

    await expect(lookup("svc")).resolves.toEqual([
      [{ address: "fd00::7", family: 6 }],
    ]);
    expect(resolve6).toHaveBeenCalledWith("svc");
  });

  it.each([dns.NOTFOUND, dns.TIMEOUT, dns.SERVFAIL])(
    "fails on %s without asking for IPv6",
    async (code) => {
      const resolve6 = vi.fn();
      const lookup = createHostLookup(
        resolverOf(vi.fn().mockRejectedValue(errorWithCode(code)), resolve6),
      );

      await expect(lookup("svc")).rejects.toMatchObject({ code });
      expect(resolve6).not.toHaveBeenCalled();
    },
  );

  it("fails on an error without a code without asking for IPv6", async () => {
    const resolve6 = vi.fn();
    const lookup = createHostLookup(
      resolverOf(vi.fn().mockRejectedValue("refused"), resolve6),
    );

    await expect(lookup("svc")).rejects.toBe("refused");
    expect(resolve6).not.toHaveBeenCalled();
  });

  it.each(["localhost", "LOCALHOST"])(
    "finds %s on the machine, without the DNS resolver",
    async (name) => {
      const resolve4 = vi.fn();
      const lookup = createHostLookup(resolverOf(resolve4));

      const [addresses] = await lookup(name);

      expect(resolve4).not.toHaveBeenCalled();
      expect(addresses.length).toBeGreaterThan(0);
      for (const { address, family } of addresses) {
        expect(["127.0.0.1", "::1"]).toContain(address);
        expect(family).toBe(address.includes(":") ? 6 : 4);
      }
    },
  );

  it("is an async function, which axios calls without a callback", () => {
    expect(healthCheckLookup.constructor.name).toBe("AsyncFunction");
  });
});

/**
 * A DNS server on the loopback. It answers `answered` with 127.0.0.1 and
 * any AAAA query with no record; every other name gets no answer at all, as
 * the resolver of the server does for a container that is not there.
 */
async function startDnsServer(answered: string) {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (query, peer) => {
    // The question starts after the 12 bytes of the header
    let end = 12;
    const labels: string[] = [];
    while (query[end]) {
      const length = query[end] ?? 0;
      labels.push(query.toString("latin1", end + 1, end + 1 + length));
      end += length + 1;
    }
    const type = query.readUInt16BE(end + 1);
    const question = query.subarray(12, end + 5);
    if (labels.join(".") !== answered) return;
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2); // response, recursion available
    header.writeUInt16BE(1, 4);
    const isA = type === 1;
    header.writeUInt16BE(isA ? 1 : 0, 6);
    const answer = isA
      ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1])
      : Buffer.alloc(0);
    socket.send(
      Buffer.concat([header, question, answer]),
      peer.port,
      peer.address,
    );
  });
  await new Promise<void>((resolve) => {
    socket.bind(0, "127.0.0.1", resolve);
  });
  const { port } = socket.address();
  const resolver = new dns.promises.Resolver({ timeout: 300, tries: 1 });
  resolver.setServers([`127.0.0.1:${port}`]);
  return { resolver, close: () => socket.close() };
}

describe("createHostLookup on a DNS server", () => {
  let server: Awaited<ReturnType<typeof startDnsServer>>;

  beforeAll(async () => {
    server = await startDnsServer("present-service");
  });

  afterAll(() => {
    server.close();
  });

  // The fault seen on the real e2e (2026-12-12): eight names that did not
  // resolve held the libuv pool, and the lookup of the notification service
  // waited behind them past the 5 s of the dispatch
  it("leaves the lookups of the process free while names get no answer", async () => {
    const lookup = createHostLookup(server.resolver);
    const order: string[] = [];

    const mute = Array.from({ length: 8 }, (_, index) =>
      lookup(`absent-service-${index}`).then(
        () => {
          order.push("absent resolved");
        },
        (error: NodeJS.ErrnoException) => {
          order.push(`absent ${error.code}`);
        },
      ),
    );
    const other = dns.promises.lookup("localhost").then(() => {
      order.push("other lookup");
    });
    await Promise.all([...mute, other]);

    expect(order).toEqual([
      "other lookup",
      ...Array.from({ length: 8 }, () => `absent ${dns.TIMEOUT}`),
    ]);
  });

  it("is the lookup axios uses to reach a service by its name", async () => {
    const service = http.createServer((_request, response) => {
      response.setHeader("Connection", "close");
      response.end(JSON.stringify({ status: "UP" }));
    });
    await new Promise<void>((resolve) => {
      service.listen(0, "127.0.0.1", resolve);
    });
    const { port } = service.address() as AddressInfo;

    try {
      const response = await axios.get(
        `http://present-service:${port}/health`,
        { lookup: createHostLookup(server.resolver), timeout: 2000 },
      );

      expect(response.data).toEqual({ status: "UP" });
    } finally {
      service.close();
    }
  });
});
