import dns from "node:dns";

/** An address of a host, as the `lookup` option of axios takes it. */
interface HostAddress {
  address: string;
  family: 4 | 6;
}

/** The two queries of a DNS resolver the health checks use. */
export interface AddressResolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

/** Resolves a host name into the addresses a request may connect to. */
export type HostLookup = (hostname: string) => Promise<[HostAddress[]]>;

// Below the 5 s of a health request: a DNS server that does not answer ends
// the check with a DNS error, not with the timeout of the request
const RESOLVE_TIMEOUT_MS = 2000;
const RESOLVE_TRIES = 1;

/**
 * Answers c-ares does not give: it reads neither /etc/hosts nor the name of
 * the machine itself, which dns.lookup finds without any DNS query.
 */
const LOCAL_NAMES = new Set(["localhost"]);

const errorCodeOf = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

async function addressesOf(
  resolver: AddressResolver,
  hostname: string,
): Promise<HostAddress[]> {
  try {
    const addresses = await resolver.resolve4(hostname);
    return addresses.map((address) => ({ address, family: 4 }));
  } catch (error) {
    // A name without an IPv4 address may still have an IPv6 one
    if (errorCodeOf(error) !== dns.NODATA) throw error;
  }
  const addresses = await resolver.resolve6(hostname);
  return addresses.map((address) => ({ address, family: 6 }));
}

/**
 * The resolution of the names the health checks reach, through `resolver`
 * (c-ares) rather than dns.lookup. dns.lookup waits for getaddrinfo on one
 * of the four threads of the libuv pool, which the whole process shares:
 * bcrypt, the database connections and the notification client use them
 * too. A monitored service whose name does not resolve held a thread for the
 * whole resolver timeout (5 s, EAI_AGAIN, on the server as well); four checks
 * at once held them all, and a dispatch to the notification service gave up
 * after its own 5 s without having connected. A c-ares query waits on a
 * socket and holds no thread.
 */
export function createHostLookup(resolver: AddressResolver): HostLookup {
  // An async function: axios calls any other one as a callback lookup
  return async (hostname: string): Promise<[HostAddress[]]> => {
    if (LOCAL_NAMES.has(hostname.toLowerCase())) {
      const local = await dns.promises.lookup(hostname, { all: true });
      return [
        local.map(({ address, family }) => ({
          address,
          family: family === 6 ? 6 : 4,
        })),
      ];
    }
    return [await addressesOf(resolver, hostname)];
  };
}

/** The lookup of the health checks, on the DNS servers of the system. */
export const healthCheckLookup: HostLookup = createHostLookup(
  new dns.promises.Resolver({
    timeout: RESOLVE_TIMEOUT_MS,
    tries: RESOLVE_TRIES,
  }),
);
