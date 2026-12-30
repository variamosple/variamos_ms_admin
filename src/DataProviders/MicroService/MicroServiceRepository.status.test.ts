import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { MicroServiceFilter } from "#src/Domain/MicroService/Entity/MicroServiceFilter.js";
import type { HealthLogStatistics } from "./HealthLogStatistics.js";
import {
  MAX_UPTIME_CACHE_ENTRIES,
  MicroServiceRepositoryImpl,
} from "./MicroServiceRepository.js";

/** Status shown for one service (EV-106): no UP, time or date without a check. */
describe("MicroServiceRepositoryImpl.queryByName status", () => {
  let repository: MicroServiceRepositoryImpl;

  const runningContainer = {
    Id: "c1",
    Names: ["/ms_auth"],
    State: "running",
    Status: "Up 2 hours",
    Created: 1_700_000_000,
    Labels: { "variamos.service.monitored": "true" },
  };

  let latestChecks: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    latestChecks = vi.fn().mockResolvedValue(new Map());
    repository = new MicroServiceRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
      // No check in the uptime period
      statistics: {
        uptimeCounts: vi.fn().mockResolvedValue(new Map()),
        lastStatuses: vi.fn().mockResolvedValue(new Map()),
        latestChecks,
      } as unknown as HealthLogStatistics,
    });
    // Discovery and Docker are replaced by one running container
    vi.spyOn(
      repository as unknown as { discoverServiceDefinitions: () => unknown },
      "discoverServiceDefinitions",
    ).mockResolvedValue([
      {
        name: "ms_auth",
        displayName: "Auth",
        targetUrl: "http://ms_auth:4000",
      },
    ]);
    vi.spyOn(
      (
        repository as unknown as {
          dockerConnection: { listContainers: () => unknown };
        }
      ).dockerConnection,
      "listContainers",
    ).mockResolvedValue([runningContainer]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const query = () => repository.queryByName(new RequestModel("tx", "ms_auth"));

  it("shows NO_DATA for a running container never checked", async () => {
    latestChecks.mockResolvedValue(new Map());

    const { data, errorCode } = await query();

    expect(errorCode).toBeUndefined();
    expect(data?.health.status).toBe("NO_DATA");
    expect(data?.health.responseTimeMs).toBeUndefined();
    expect(data?.health.checkedAt).toBeUndefined();
    expect(data?.uptimeSummary?.currentStatus).toBe("NO_DATA");
    expect(data?.replicasCount).toBe(1);
  });

  it("shows the last persisted check of a running container", async () => {
    const checkedAt = new Date("2026-10-24T10:00:00Z");
    latestChecks.mockResolvedValue(
      new Map([
        [
          "ms_auth",
          {
            status: "DOWN",
            responseTimeMs: 812,
            checkedAt,
          },
        ],
      ]),
    );

    const { data } = await query();

    expect(data?.health).toMatchObject({
      status: "DOWN",
      responseTimeMs: 812,
      checkedAt,
    });
  });
});

/** The list asks Docker and PostgreSQL once for all its services (EV-101). */
describe("MicroServiceRepositoryImpl.queryMicroServices", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists the containers once and reads the uptime of every service in one go", async () => {
    const container = (name: string) => ({
      Id: `id-${name}`,
      Names: [`/${name}`],
      State: "running",
      Status: "Up 2 hours",
      Created: 1_700_000_000,
      Labels: {
        "variamos.service.monitored": "true",
        "variamos.service.name": name,
      },
    });
    const uptimeCounts = vi.fn().mockResolvedValue(new Map());
    const latestChecks = vi.fn().mockResolvedValue(new Map());
    const repository = new MicroServiceRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
      statistics: {
        uptimeCounts,
        lastStatuses: vi.fn().mockResolvedValue(new Map()),
        latestChecks,
      } as unknown as HealthLogStatistics,
    });
    const listContainers = vi
      .spyOn(
        (
          repository as unknown as {
            dockerConnection: { listContainers: () => unknown };
          }
        ).dockerConnection,
        "listContainers",
      )
      .mockResolvedValue([container("ms_auth"), container("ms_bugs")]);

    const { data } = await repository.queryMicroServices(
      new RequestModel("tx", new MicroServiceFilter()),
    );

    expect(data?.map((service) => service.serviceName)).toEqual([
      "ms_auth",
      "ms_bugs",
    ]);
    expect(data?.map((service) => service.containers.length)).toEqual([1, 1]);
    expect(listContainers).toHaveBeenCalledTimes(1);
    expect(uptimeCounts).toHaveBeenCalledTimes(1);
    expect(uptimeCounts.mock.calls[0]?.[0]).toEqual(["ms_auth", "ms_bugs"]);
    expect(latestChecks).toHaveBeenCalledTimes(1);
    expect(latestChecks.mock.calls[0]?.[0]).toEqual(["ms_auth", "ms_bugs"]);
  });
});

/** Every screen open within UPTIME_MAX_AGE_MS reads one computation (EV-92). */
describe("MicroServiceRepositoryImpl uptime kept between screens", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const repositoryWith = (uptimeMaxAgeMs?: number) => {
    const uptimeCounts = vi.fn().mockResolvedValue(new Map());
    const repository = new MicroServiceRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
      statistics: {
        uptimeCounts,
        lastStatuses: vi.fn().mockResolvedValue(new Map()),
        latestChecks: vi.fn().mockResolvedValue(new Map()),
      } as unknown as HealthLogStatistics,
      uptimeMaxAgeMs,
    });
    vi.spyOn(
      (
        repository as unknown as {
          dockerConnection: { listContainers: () => unknown };
        }
      ).dockerConnection,
      "listContainers",
    ).mockResolvedValue([
      {
        Id: "id-ms_auth",
        Names: ["/ms_auth"],
        State: "running",
        Status: "Up 2 hours",
        Created: 1_700_000_000,
        Labels: {
          "variamos.service.monitored": "true",
          "variamos.service.name": "ms_auth",
        },
      },
    ]);
    const list = () =>
      repository.queryMicroServices(
        new RequestModel("tx", new MicroServiceFilter()),
      );
    return { list, repository, uptimeCounts };
  };

  it("computes the uptime once for two lists in a row", async () => {
    const { list, uptimeCounts } = repositoryWith();

    await list();
    const { data } = await list();

    expect(uptimeCounts).toHaveBeenCalledTimes(1);
    expect(data?.[0]?.uptimeSummary?.serviceName).toBe("ms_auth");
  });

  it("computes it again once the summary is older than the limit", async () => {
    const { list, uptimeCounts } = repositoryWith(0);

    await list();
    await list();

    expect(uptimeCounts).toHaveBeenCalledTimes(2);
  });

  it("keeps the history of another period apart", async () => {
    const { list, repository, uptimeCounts } = repositoryWith();

    await list();
    await repository.getHealthHistory(
      new RequestModel("tx", { serviceName: "ms_auth", days: 7 }),
    );

    expect(uptimeCounts).toHaveBeenCalledTimes(2);
    expect(uptimeCounts.mock.calls[1]?.[1].since.getTime()).toBeGreaterThan(
      uptimeCounts.mock.calls[0]?.[1].since.getTime(),
    );
  });

  it("evicts the oldest uptime cache entry once MAX_UPTIME_CACHE_ENTRIES is exceeded", async () => {
    const { repository, uptimeCounts } = repositoryWith(60_000);

    for (let i = 0; i <= MAX_UPTIME_CACHE_ENTRIES; i++) {
      await repository.getHealthHistory(
        new RequestModel("tx", { serviceName: `svc_${i}`, days: 30 }),
      );
    }
    expect(uptimeCounts).toHaveBeenCalledTimes(MAX_UPTIME_CACHE_ENTRIES + 1);

    // svc_0 was evicted when svc_64 arrived, so asking for it recomputes.
    await repository.getHealthHistory(
      new RequestModel("tx", { serviceName: "svc_0", days: 30 }),
    );
    expect(uptimeCounts).toHaveBeenCalledTimes(MAX_UPTIME_CACHE_ENTRIES + 2);
  });
});
