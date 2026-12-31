import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import logger from "#src/common/logger.js";
import { runWithRequestId } from "#src/common/requestContext.js";
import type { MicroServiceHealthInfo } from "#src/Domain/MicroService/Entity/MicroServiceHealth.js";
import type { ServiceDefinition } from "#src/Domain/MicroService/Entity/ServiceDefinition.js";
import type { IHealthLogArchive } from "#src/Domain/MicroService/Repository/IHealthLogArchive.js";
import type { IMicroServiceRepository } from "#src/Domain/MicroService/Repository/IMicroServiceRepository.js";
import {
  answersAs,
  DEGRADED_LATENCY_MS,
  HealthCheckCollector,
  mapWithConcurrency,
  withoutTrailingSlashes,
} from "./HealthCheckCollector.js";
import { healthCheckLookup } from "./healthCheckLookup.js";

// The tests that do not reach the retention
const noArchive = {} as IHealthLogArchive;

const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("withoutTrailingSlashes", () => {
  it.each([
    ["http://svc:8080", "http://svc:8080"],
    ["http://svc:8080/", "http://svc:8080"],
    ["http://svc:8080///", "http://svc:8080"],
    ["http://svc:8080/api/", "http://svc:8080/api"],
    ["///", ""],
    ["", ""],
  ])("turns %j into %j", (url, expected) => {
    expect(withoutTrailingSlashes(url)).toBe(expected);
  });

  it("reads a long run of slashes in linear time", () => {
    const start = performance.now();

    expect(withoutTrailingSlashes(`${"/".repeat(100_000)}x`)).toBe(
      `${"/".repeat(100_000)}x`,
    );
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("mapWithConcurrency", () => {
  it("keeps the order of the items whatever the completion order", async () => {
    const outcomes = await mapWithConcurrency([30, 10, 20], 3, async (ms) => {
      await delay(ms);
      return ms;
    });

    expect(outcomes).toEqual([
      { status: "fulfilled", value: 30 },
      { status: "fulfilled", value: 10 },
      { status: "fulfilled", value: 20 },
    ]);
  });

  it("never runs more tasks at once than the limit", async () => {
    let running = 0;
    let maxRunning = 0;

    await mapWithConcurrency(Array.from({ length: 10 }), 4, async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await delay(5);
      running--;
    });

    expect(maxRunning).toBe(4);
  });

  it("goes on when a task fails", async () => {
    const outcomes = await mapWithConcurrency([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error("boom");
      return n;
    });

    expect(outcomes.map((o) => o.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
  });

  it("returns an empty list for no items", async () => {
    await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });
});

describe("HealthCheckCollector.triggerHealthChecks", () => {
  const services: ServiceDefinition[] = Array.from({ length: 7 }, (_, i) => ({
    name: `service_${i}`,
    displayName: `Service ${i}`,
    defaultPort: 3000 + i,
    healthPath: "/health",
  })) as ServiceDefinition[];

  const repository = () =>
    ({
      discoverServiceDefinitions: vi.fn().mockResolvedValue(services),
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    }) as unknown as IMicroServiceRepository;

  // Fake check: every service takes 40 ms, odd ones are DOWN
  const fakeCheck = async (
    service: ServiceDefinition,
  ): Promise<MicroServiceHealthInfo> => {
    await delay(40);
    const index = Number(service.name.split("_")[1]);
    return {
      serviceName: service.name,
      status: index % 2 ? "DOWN" : "UP",
      responseTimeMs: 40,
      checkedAt: new Date(),
    };
  };

  const run = async (concurrency: number) => {
    const collector = new HealthCheckCollector(
      repository(),
      noArchive,
      concurrency,
    );
    vi.spyOn(collector, "checkService").mockImplementation(fakeCheck);
    const start = Date.now();
    const results = await collector.triggerHealthChecks();
    return { results, durationMs: Date.now() - start };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the same statuses, in the same order, as one check at a time", async () => {
    const sequential = await run(1);
    const parallel = await run(4);

    const summary = (r: MicroServiceHealthInfo[]) =>
      r.map((info) => `${info.serviceName}:${info.status}`);
    expect(summary(parallel.results)).toEqual(summary(sequential.results));
    expect(parallel.results).toHaveLength(7);
  });

  it("checks services in parallel batches", async () => {
    const sequential = await run(1);
    const parallel = await run(4);

    // 7 services: 7 rounds one at a time, 2 rounds four at a time
    expect(sequential.durationMs).toBeGreaterThanOrEqual(7 * 40);
    expect(parallel.durationMs).toBeLessThan(5 * 40);
  });

  it("keeps the other results when one check throws", async () => {
    vi.spyOn(logger, "err").mockImplementation(() => {});
    const collector = new HealthCheckCollector(repository(), noArchive, 4);
    vi.spyOn(collector, "checkService").mockImplementation(async (service) => {
      if (service.name === "service_3") throw new Error("database down");
      return fakeCheck(service);
    });

    const results = await collector.triggerHealthChecks();

    expect(results.map((r) => r.serviceName)).not.toContain("service_3");
    expect(results).toHaveLength(6);
  });
});

describe("HealthCheckCollector.checkService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("aborts the other candidate requests once one URL answers", async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(axios, "get").mockImplementation((url, config) => {
      const signal = config?.signal as AbortSignal;
      signals.push(signal);
      if (String(url).includes("10.0.0.1")) {
        return Promise.resolve({ status: 200, data: { status: "UP" } });
      }
      // The other candidate never answers until it is aborted
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);

    const info = await collector.checkService({
      name: "variamos_ms_languages",
      displayName: "Languages",
      defaultPort: 4000,
      healthPath: "/health",
      containerIps: ["10.0.0.1"],
      containerNamePattern: "variamos-ms-languages",
    } as ServiceDefinition);

    expect(info.status).toBe("UP");
    expect(signals.length).toBeGreaterThan(1);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  // A name that does not resolve must not hold the threads of the libuv pool
  // that dns.lookup uses for the whole admin (healthCheckLookup)
  it("resolves the names of every candidate without dns.lookup", async () => {
    const get = vi
      .spyOn(axios, "get")
      .mockRejectedValue(new Error("ECONNREFUSED"));
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;

    await new HealthCheckCollector(repo, noArchive).checkService({
      name: "variamos_ms_languages",
      displayName: "Languages",
      defaultPort: 4000,
      healthPath: "/health",
      containerIps: ["10.0.0.1"],
      containerNamePattern: "variamos-ms-languages",
      targetUrl: "http://variamosmslanguagesaws:4000",
    } as ServiceDefinition);

    expect(get.mock.calls.map(([url]) => url)).toEqual([
      "http://10.0.0.1:4000/health",
      "http://variamos-ms-languages:4000/health",
      "http://variamosmslanguagesaws:4000/health",
    ]);
    for (const [, config] of get.mock.calls) {
      expect(config?.lookup).toBe(healthCheckLookup);
    }
  });
});

describe("HealthCheckCollector.checkService latency threshold", () => {
  const service = {
    name: "variamos_ms_languages",
    displayName: "Languages",
    defaultPort: 4000,
    healthPath: "/health",
    containerIps: ["10.0.0.1"],
  } as ServiceDefinition;

  const checkAnsweringAfter = async (latencyMs: number, body = {}) => {
    vi.useFakeTimers();
    vi.spyOn(axios, "get").mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ status: 200, data: body }), latencyMs);
        }),
    );
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;
    const pending = new HealthCheckCollector(repo, noArchive).checkService(
      service,
    );
    await vi.advanceTimersByTimeAsync(latencyMs);
    return pending;
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps a service that answers at the threshold UP", async () => {
    const info = await checkAnsweringAfter(DEGRADED_LATENCY_MS);

    expect(info.status).toBe("UP");
  });

  it("marks a service slower than the threshold DEGRADED", async () => {
    const info = await checkAnsweringAfter(DEGRADED_LATENCY_MS + 1);

    expect(info.status).toBe("DEGRADED");
    expect(info.responseTimeMs).toBe(DEGRADED_LATENCY_MS + 1);
  });

  it("reads a 503 that declares DEGRADED as DEGRADED, not DOWN", async () => {
    vi.spyOn(axios, "get").mockResolvedValue({
      status: 503,
      data: { status: "DEGRADED" },
    });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;

    const info = await new HealthCheckCollector(repo, noArchive).checkService(
      service,
    );

    expect(info.status).toBe("DEGRADED");
  });

  it("keeps a 503 without a health body DOWN", async () => {
    vi.spyOn(axios, "get").mockResolvedValue({
      status: 503,
      data: "<html>Service Unavailable</html>",
    });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;

    const info = await new HealthCheckCollector(repo, noArchive).checkService(
      service,
    );

    expect(info.status).toBe("DOWN");
  });

  it("keeps a fast service that declares itself degraded DEGRADED", async () => {
    const info = await checkAnsweringAfter(10, { status: "DEGRADED" });

    expect(info.status).toBe("DEGRADED");
  });
});

describe("answersAs", () => {
  it.each([
    ["variamos_ms_languages", true],
    ["variamos-ms-languages", true],
    [" Variamos_MS_Languages ", true],
    [undefined, true],
    [42, true],
    ["vms_projects", false],
  ])("reads %j as %s for variamos_ms_languages", (announced, expected) => {
    expect(answersAs(announced, "variamos_ms_languages")).toBe(expected);
  });
});

/** A health answer from another service is not taken (EV-71). */
describe("HealthCheckCollector.checkService identity", () => {
  const service = {
    name: "variamos_ms_languages",
    displayName: "Languages",
    defaultPort: 4000,
    healthPath: "/health",
    containerIps: ["10.0.0.1"],
  } as ServiceDefinition;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const check = async (nameAt: (url: string) => string) => {
    vi.spyOn(axios, "get").mockImplementation(async (url) => ({
      status: 200,
      data: { status: "UP", serviceName: nameAt(url) },
    }));
    const recordHealthCheck = vi.fn().mockResolvedValue(undefined);
    const repo = { recordHealthCheck } as unknown as IMicroServiceRepository;
    const info = await new HealthCheckCollector(repo, noArchive).checkService(
      service,
    );
    return { info, recorded: recordHealthCheck.mock.calls[0]?.[0] };
  };

  it("keeps a service that gives its own name UP", async () => {
    const { info } = await check(() => "variamos-ms-languages");

    expect(info.status).toBe("UP");
    expect(info.errorMessage).toBeUndefined();
  });

  it("marks a service DOWN when every address answers for another one", async () => {
    const { info, recorded } = await check(() => "vms_projects");

    expect(info.status).toBe("DOWN");
    expect(recorded).toMatchObject({
      status: "DOWN",
      errorMessage: "Answered as another service: vms_projects",
    });
  });

  it("takes the address that answers for the service checked", async () => {
    // The old container address now belongs to another service
    const { info } = await check((url) =>
      url.includes("10.0.0.1") ? "vms_projects" : "variamos_ms_languages",
    );

    expect(info.status).toBe("UP");
  });
});

describe("HealthCheckCollector.runDailyAggregationAndPurge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves the complete days still whole, then purges the older checks", async () => {
    const aggregateDays = vi.fn().mockResolvedValue(58);
    const purgeChecksBefore = vi.fn().mockResolvedValue(2880);
    const collector = new HealthCheckCollector(
      {} as IMicroServiceRepository,
      { aggregateDays, purgeChecksBefore },
      4,
    );

    const outcome = await collector.runDailyAggregationAndPurge(
      30,
      new Date("2026-10-25T09:30:00.000Z"),
    );

    // 25 September is already partly purged; 25 October is not over
    expect(aggregateDays).toHaveBeenCalledWith(
      new Date("2026-09-26T00:00:00.000Z"),
      new Date("2026-10-25T00:00:00.000Z"),
    );
    expect(purgeChecksBefore).toHaveBeenCalledWith(
      new Date("2026-09-25T09:30:00.000Z"),
    );
    expect(outcome).toEqual({ aggregatedDays: 58, purgedLogs: 2880 });
  });
});

// ADM-N51: the collector runs as background tasks, which count its failures
describe("HealthCheckCollector failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lets a failed aggregation through", async () => {
    const collector = new HealthCheckCollector({} as IMicroServiceRepository, {
      aggregateDays: vi.fn().mockRejectedValue(new Error("db down")),
      purgeChecksBefore: vi.fn(),
    });

    await expect(collector.runDailyAggregationAndPurge()).rejects.toThrow(
      "db down",
    );
  });

  it("fails a cycle whose services cannot be listed, but not a check asked by hand", async () => {
    vi.spyOn(logger, "err").mockImplementation(() => undefined);
    const repo = {
      discoverServiceDefinitions: vi
        .fn()
        .mockRejectedValue(new Error("docker down")),
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);

    await expect(collector.collectAll()).rejects.toThrow("docker down");
    await expect(collector.triggerHealthChecks()).resolves.toEqual([]);
    // The failed cycle does not block the next one
    await expect(collector.collectAll()).rejects.toThrow("docker down");
  });
});

describe("HealthCheckCollector check listeners", () => {
  const service = {
    name: "variamos_ms_languages",
    displayName: "Languages",
    defaultPort: 4000,
    healthPath: "/health",
    containerIps: ["10.0.0.1"],
  } as ServiceDefinition;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tells each listener of the recorded check, even when one fails", async () => {
    vi.spyOn(axios, "get").mockRejectedValue(new Error("ECONNREFUSED"));
    vi.spyOn(logger, "err").mockImplementation(() => undefined);
    const recordHealthCheck = vi.fn().mockResolvedValue(undefined);
    const repo = { recordHealthCheck } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);
    const seen: MicroServiceHealthInfo[] = [];
    collector.addCheckListener(() => Promise.reject(new Error("mail down")));
    collector.addCheckListener(async (check) => {
      seen.push(check);
    });

    const info = await collector.checkService(service);

    expect(info.status).toBe("DOWN");
    expect(recordHealthCheck).toHaveBeenCalledWith(info);
    expect(seen).toEqual([info]);
    expect(logger.err).toHaveBeenCalledWith(
      "Health check listener failed for variamos_ms_languages: mail down",
    );
  });

  it("records a check asked by hand without telling the listeners (MET-26)", async () => {
    vi.spyOn(axios, "get").mockRejectedValue(new Error("ECONNREFUSED"));
    const recordHealthCheck = vi.fn().mockResolvedValue(undefined);
    const repo = {
      discoverServiceDefinitions: vi.fn().mockResolvedValue([service]),
      recordHealthCheck,
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);
    const listener = vi.fn().mockResolvedValue(undefined);
    collector.addCheckListener(listener);

    const [manual] = await collector.triggerHealthChecks(service.name);
    await collector.collectAll();

    expect(manual?.status).toBe("DOWN");
    expect(recordHealthCheck).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("HealthCheckCollector runs one after the other (INF-13)", () => {
  const services = ["a", "b"].map((name) => ({
    name,
    displayName: name.toUpperCase(),
    defaultPort: 4000,
    healthPath: "/health",
  })) as ServiceDefinition[];

  const collectorWithSlowChecks = () => {
    const repo = {
      discoverServiceDefinitions: vi.fn().mockResolvedValue(services),
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);
    const checked: string[] = [];
    vi.spyOn(collector, "checkService").mockImplementation(async (s) => {
      await delay(20);
      checked.push(s.name);
      return {
        serviceName: s.name,
        status: "UP",
        responseTimeMs: 20,
        checkedAt: new Date(),
      };
    });
    return { collector, checked };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks every service in the cycle that comes during a check by hand", async () => {
    const { collector, checked } = collectorWithSlowChecks();

    const manual = collector.triggerHealthChecks("a");
    const cycle = collector.collectAll();
    await Promise.all([manual, cycle]);

    expect(checked).toEqual(["a", "a", "b"]);
  });

  it("checks by hand during a scheduled cycle instead of answering nothing", async () => {
    const { collector, checked } = collectorWithSlowChecks();

    const cycle = collector.collectAll();
    const manual = await collector.triggerHealthChecks("B");
    await cycle;

    expect(manual.map((m) => m.serviceName)).toEqual(["b"]);
    expect(checked).toEqual(["a", "b", "b"]);
  });

  it("shares a pending check by hand of the same service", async () => {
    const { collector, checked } = collectorWithSlowChecks();

    const first = collector.triggerHealthChecks("a");
    const second = collector.triggerHealthChecks("A");

    expect(second).toBe(first);
    await first;
    expect(checked).toEqual(["a"]);
    // Once done, a new click checks again
    await collector.triggerHealthChecks("a");
    expect(checked).toEqual(["a", "a"]);
  });
});

describe("HealthCheckCollector.checkService redirect and response size limits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sets maxRedirects: 0 and caps response body sizes to 64 KiB", async () => {
    const get = vi
      .spyOn(axios, "get")
      .mockResolvedValue({ status: 200, data: { status: "UP" } });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;

    await new HealthCheckCollector(repo, noArchive).checkService({
      name: "variamos_ms_languages",
      displayName: "Languages",
      defaultPort: 4000,
      healthPath: "/health",
      containerIps: ["10.0.0.1"],
    } as ServiceDefinition);

    expect(get).toHaveBeenCalledWith(
      "http://10.0.0.1:4000/health",
      expect.objectContaining({
        maxRedirects: 0,
        maxContentLength: 65_536,
        maxBodyLength: 65_536,
      }),
    );
  });

  it("refuses a 302 redirect without following it to the redirect target", async () => {
    let targetHit = false;
    const server = createServer((req, res) => {
      if (req.url === "/target") {
        targetHit = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "UP" }));
        return;
      }
      res.writeHead(302, { Location: "/target" });
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;

    try {
      const repo = {
        recordHealthCheck: vi.fn().mockResolvedValue(undefined),
      } as unknown as IMicroServiceRepository;

      const info = await new HealthCheckCollector(repo, noArchive).checkService(
        {
          name: "variamos_ms_languages",
          displayName: "Languages",
          defaultPort: port,
          healthPath: "/health",
          containerIps: ["127.0.0.1"],
        } as ServiceDefinition,
      );

      expect(info.status).toBe("DOWN");
      expect(targetHit).toBe(false);
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });

  it("refuses a 302 redirect even when its body declares DEGRADED", async () => {
    vi.spyOn(axios, "get").mockResolvedValue({
      status: 302,
      data: { status: "DEGRADED" },
    });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;

    const info = await new HealthCheckCollector(repo, noArchive).checkService({
      name: "variamos_ms_languages",
      displayName: "Languages",
      defaultPort: 4000,
      healthPath: "/health",
      containerIps: ["10.0.0.1"],
    } as ServiceDefinition);

    expect(info.status).toBe("DOWN");
  });
});

describe("HealthCheckCollector.checkService failure cause and UP to DOWN logging", () => {
  const service = {
    name: "variamos_ms_languages",
    displayName: "Languages",
    defaultPort: 4000,
    healthPath: "/health",
    containerIps: ["10.0.0.1"],
  } as ServiceDefinition;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records errorMessage and logs the underlying cause via describeError once on UP to DOWN transition", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const get = vi.spyOn(axios, "get");
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);

    get.mockResolvedValueOnce({ status: 200, data: { status: "UP" } });
    const up = await collector.checkService(service);
    expect(up.status).toBe("UP");
    expect(warn).not.toHaveBeenCalled();

    const networkError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
      config: { headers: { Authorization: "Bearer secret-token" } },
    });
    get.mockRejectedValue(networkError);

    const firstDown = await collector.checkService(service);
    expect(firstDown.status).toBe("DOWN");
    expect(firstDown.errorMessage).toContain("connect ECONNREFUSED");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("variamos_ms_languages"),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
    expect(warn.mock.calls[0]?.[0]).not.toContain("secret-token");

    // Repeated DOWN checks do not spam warnings.
    await collector.checkService(service);
    expect(warn).toHaveBeenCalledTimes(1);

    // Recovering and failing again logs the new transition.
    get.mockResolvedValueOnce({ status: 200, data: { status: "UP" } });
    await collector.checkService(service);
    get.mockRejectedValueOnce(new Error("HTTP status 502"));
    const secondDown = await collector.checkService(service);
    expect(secondDown.errorMessage).toContain("HTTP status 502");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("propagates x-request-id on outbound probes when triggered inside a request", async () => {
    const get = vi
      .spyOn(axios, "get")
      .mockResolvedValueOnce({ status: 200, data: { status: "UP" } });
    const repo = {
      recordHealthCheck: vi.fn().mockResolvedValue(undefined),
    } as unknown as IMicroServiceRepository;
    const collector = new HealthCheckCollector(repo, noArchive);
    const requestId = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

    await runWithRequestId(requestId, () => collector.checkService(service));

    expect(get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { "x-request-id": requestId },
      }),
    );
  });
});
