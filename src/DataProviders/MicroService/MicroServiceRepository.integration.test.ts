import { readFileSync } from "node:fs";
import { QueryTypes, Sequelize } from "sequelize";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { MicroServiceFilter } from "#src/Domain/MicroService/Entity/MicroServiceFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { MicroServiceRepositoryImpl } from "./MicroServiceRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_microservice_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const HOUR_MS = 60 * 60 * 1000;

// A monitored container, as Docker lists it
const container = (name: string, state = "running") => ({
  Id: `id-${name}`,
  Names: [`/${name}`],
  State: state,
  Status: state === "running" ? "Up 2 hours" : "Exited (1)",
  Created: 1_700_000_000,
  Labels: {
    "variamos.service.monitored": "true",
    "variamos.service.name": name,
  },
  Ports: [],
});

/**
 * The monitored services and their health checks on PostgreSQL (EV-94 V3c,
 * TST-BACK-03): the checks recorded, the last one per service, the uptime
 * of a period. Docker is replaced by the containers it would list.
 */
describe.skipIf(!url)("MicroServiceRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let Repository: typeof MicroServiceRepositoryImpl;
  let services: MicroServiceRepositoryImpl;
  let listed: ReturnType<typeof container>[];

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const repositoryOf = (config: { uptimeMaxAgeMs?: number } = {}) => {
    const repository = new Repository({
      docker: { socketPath: "/nonexistent/docker.sock" },
      ...config,
    });
    vi.spyOn(
      (
        repository as unknown as {
          dockerConnection: { listContainers: () => Promise<unknown> };
        }
      ).dockerConnection,
      "listContainers",
    ).mockImplementation(async () => listed);
    return repository;
  };

  // A check of a service, so many hours ago
  const checked = (
    serviceName: string,
    hoursAgo: number,
    status = "UP",
    responseTimeMs = 100,
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".microservice_health_logs
         (service_name, status, response_time_ms, checked_at)
       VALUES (:serviceName, :status, :responseTimeMs, :checkedAt)`,
      {
        replacements: {
          serviceName,
          status,
          responseTimeMs,
          checkedAt: new Date(Date.now() - hoursAgo * HOUR_MS),
        },
      },
    );

  const byName = (name: string, repository = services) =>
    repository.queryByName(new RequestModel("tx", name));

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(productionSchema());
    await runMigrations(setup, SCHEMA);

    // The models are bound to the connection read from the environment when
    // they load: point it at the test schema, then load them again
    const target = new URL(url as string);
    vi.stubEnv("DB_HOST", target.hostname);
    vi.stubEnv("DB_PORT", target.port || "5432");
    vi.stubEnv("DB_USER", decodeURIComponent(target.username));
    vi.stubEnv("DB_PASSWORD", decodeURIComponent(target.password));
    vi.stubEnv("DB_DATABASE", target.pathname.slice(1));
    vi.stubEnv("DB_SCHEMA", SCHEMA);
    vi.stubEnv("DB_SSL", "false");
    vi.resetModules();
    orm = (await import("#src/Infrastructure/VariamosORM.js")).default;
    ({ MicroServiceRepositoryImpl: Repository } = await import(
      "./MicroServiceRepository.js"
    ));
  });

  beforeEach(async () => {
    listed = [container("ms_auth"), container("ms_languages")];
    services = repositoryOf({ uptimeMaxAgeMs: 0 });
    await setup.query(
      `TRUNCATE "${SCHEMA}".microservice_health_logs,
                "${SCHEMA}".microservice_daily_stats`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a health check", () => {
    it("is recorded with its status, its time and a code; a failure with its reason", async () => {
      await services.recordHealthCheck({
        serviceName: "ms_auth",
        status: "UP",
        responseTimeMs: 42,
      });
      await services.recordHealthCheck({
        serviceName: "ms_auth",
        status: "DOWN",
        responseTimeMs: 3000,
        errorMessage: "connect ECONNREFUSED",
      });
      await services.recordHealthCheck({
        serviceName: "ms_languages",
        status: "DOWN",
      });

      const rows = await select(
        `SELECT service_name, status, response_time_ms, http_status_code,
                error_message, checked_at IS NOT NULL AS dated
           FROM "${SCHEMA}".microservice_health_logs ORDER BY id`,
      );

      expect(rows).toEqual([
        {
          service_name: "ms_auth",
          status: "UP",
          response_time_ms: 42,
          http_status_code: 200,
          error_message: null,
          dated: true,
        },
        {
          service_name: "ms_auth",
          status: "DOWN",
          response_time_ms: 3000,
          http_status_code: 500,
          error_message: "connect ECONNREFUSED",
          dated: true,
        },
        {
          service_name: "ms_languages",
          status: "DOWN",
          response_time_ms: 0,
          http_status_code: 500,
          error_message: "Service unreachable or unhealthy",
          dated: true,
        },
      ]);
    });
  });

  describe("one service", () => {
    it("shows its own last check, by the time of the check", async () => {
      await checked("ms_auth", 3, "DOWN", 900);
      await checked("ms_auth", 1, "UP", 120);
      await checked("ms_auth", 2, "DEGRADED", 600);
      await checked("ms_languages", 0.5, "DOWN", 50);

      const { data } = await byName("ms_auth");

      expect(data?.health).toMatchObject({
        status: "UP",
        serviceName: "ms_auth",
        responseTimeMs: 120,
      });
      expect(data?.uptimeSummary).toMatchObject({
        currentStatus: "UP",
        averageResponseTimeMs: 540,
      });
    });

    it("is found by its name or its display name, in any case", async () => {
      expect((await byName("MS_AUTH")).data?.serviceName).toBe("ms_auth");
      expect((await byName("ms auth")).data?.serviceName).toBe("ms_auth");
    });

    it("unknown to Docker is not found, whatever its checks", async () => {
      await checked("ms_gone", 1);

      const response = await byName("ms_gone");

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });

    it("never checked shows no measure, and is down when its container stopped", async () => {
      listed = [container("ms_auth"), container("ms_languages", "exited")];
      await checked("ms_languages", 1, "UP");

      const auth = (await byName("ms_auth")).data;
      const languages = (await byName("ms_languages")).data;

      expect(auth?.health).toMatchObject({ status: "NO_DATA" });
      expect(auth?.health.responseTimeMs).toBeUndefined();
      expect(auth?.uptimeSummary).toMatchObject({
        uptime24hPercentage: null,
        uptime30dPercentage: null,
      });
      expect(languages?.health.status).toBe("DOWN");
    });
  });

  describe("the list of services", () => {
    it("gives each listed service its last check and its uptime, filtered by name", async () => {
      await checked("ms_auth", 30, "UP");
      await checked("ms_auth", 2, "DOWN");
      await checked("ms_auth", 1, "UP");
      await checked("ms_languages", 1, "UP");

      const all = await services.queryMicroServices(
        new RequestModel("tx", new MicroServiceFilter()),
      );
      const filtered = await services.queryMicroServices(
        new RequestModel("tx", new MicroServiceFilter("LANG")),
      );

      expect(all.totalCount).toBe(2);
      const auth = all.data?.find(
        ({ serviceName }) => serviceName === "ms_auth",
      );
      expect(auth?.uptimeSummary).toMatchObject({
        uptime24hPercentage: 50,
        uptime30dPercentage: 66.67,
      });
      expect(filtered.data?.map(({ serviceName }) => serviceName)).toEqual([
        "ms_languages",
      ]);
    });

    it("is unavailable when Docker does not answer", async () => {
      const repository = new Repository({
        docker: { socketPath: "/nonexistent/docker.sock" },
      });

      const response = await repository.queryMicroServices(
        new RequestModel("tx", new MicroServiceFilter()),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.UNAVAILABLE);
    });
  });

  describe("the health history", () => {
    it("counts the checks of the days asked only", async () => {
      await checked("ms_auth", 24 * 10, "DOWN");
      await checked("ms_auth", 24 * 2, "UP");
      await checked("ms_auth", 1, "UP");

      const week = await services.getHealthHistory(
        new RequestModel("tx", { serviceName: "ms_auth", days: 7 }),
      );
      const month = await services.getHealthHistory(
        new RequestModel("tx", { serviceName: "ms_auth" }),
      );

      expect(week.data?.uptime30dPercentage).toBe(100);
      expect(month.data?.uptime30dPercentage).toBe(66.67);
      expect(week.data?.history).toHaveLength(30);
    });

    it("is kept a while: a check recorded meanwhile shows at the next computation", async () => {
      const kept = repositoryOf();
      await checked("ms_auth", 1, "UP");
      const first = await kept.getHealthHistory(
        new RequestModel("tx", { serviceName: "ms_auth" }),
      );

      await checked("ms_auth", 0.5, "DOWN");
      const again = await kept.getHealthHistory(
        new RequestModel("tx", { serviceName: "ms_auth" }),
      );
      const fresh = await services.getHealthHistory(
        new RequestModel("tx", { serviceName: "ms_auth" }),
      );

      expect(first.data?.uptime30dPercentage).toBe(100);
      expect(again.data?.uptime30dPercentage).toBe(100);
      expect(fresh.data?.uptime30dPercentage).toBe(50);
    });

    it("is refused without a service name", async () => {
      const response = await services.getHealthHistory(
        new RequestModel("tx", { serviceName: "" }),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });
});
