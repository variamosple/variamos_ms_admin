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
import { SECRET_MASK } from "#src/Domain/Core/Secret/SecretMask.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { MicroServiceControlRepositoryImpl } from "./MicroServiceControlRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_microservice_control_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const ANA = "0b6f5c1e-2f4a-4c1d-9a3e-5d7b8c9e0f11";
const GONE = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

/**
 * The actions on the service containers and their audit log on PostgreSQL
 * (EV-94 V3c, TST-BACK-03): a line per action that succeeded, the lines of
 * a service newest first with the name of who acted, secrets masked. Docker
 * is replaced by the containers it would list.
 */
describe.skipIf(!url)("MicroServiceControlRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let control: MicroServiceControlRepositoryImpl;
  let docker: {
    listContainers: ReturnType<typeof vi.fn>;
    getContainer: ReturnType<typeof vi.fn>;
  };
  let containerActions: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    restart: ReturnType<typeof vi.fn>;
  };

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  // A line of the audit log: a change of configuration unless told
  const logged = (
    serviceName: string,
    details: object,
    performedBy: string,
    createdAt: string,
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".microservice_audit_logs
         (service_name, action_type, details, performed_by, created_at)
       VALUES (:serviceName, 'CONFIG_UPDATE', CAST(:details AS jsonb),
               :performedBy, :createdAt)`,
      {
        replacements: {
          serviceName,
          details: JSON.stringify(details),
          performedBy,
          createdAt,
        },
      },
    );

  const auditOf = (serviceName: string, limit?: number) =>
    control.queryAuditLogs(new RequestModel("tx", { serviceName, limit }));

  const lines = () =>
    select<{
      service_name: string;
      action_type: string;
      details: object;
      performed_by: string;
    }>(
      `SELECT service_name, action_type, details, performed_by
         FROM "${SCHEMA}".microservice_audit_logs ORDER BY id`,
    );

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
    const { MicroServiceControlRepositoryImpl } = await import(
      "./MicroServiceControlRepository.js"
    );
    control = new MicroServiceControlRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
    });
  });

  beforeEach(async () => {
    containerActions = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(undefined),
    };
    docker = {
      listContainers: vi.fn().mockResolvedValue([
        {
          Id: "c-auth",
          Names: ["/ms_auth"],
          Labels: {
            "variamos.service.monitored": "true",
            "variamos.service.name": "ms_auth",
          },
        },
      ]),
      getContainer: vi.fn().mockReturnValue(containerActions),
    };
    (control as unknown as { dockerConnection: unknown }).dockerConnection =
      docker;
    await setup.query(
      `TRUNCATE "${SCHEMA}".microservice_audit_logs, "${SCHEMA}".configurations,
                "${SCHEMA}"."user" CASCADE;
       INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
         VALUES ('${ANA}', 'ana', 'Ana', 'ana@uni.edu');`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("an action on a container", () => {
    it("is written to the audit log of the service once it succeeded", async () => {
      const started = await control.startMicroService(
        new RequestModel("tx", "ms_auth"),
        ANA,
      );
      const stopped = await control.stopMicroService(
        new RequestModel("tx", "ms_auth"),
        ANA,
      );
      const restarted = await control.restartMicroService(
        new RequestModel("tx", "ms_auth"),
        ANA,
      );

      expect([
        started.errorCode,
        stopped.errorCode,
        restarted.errorCode,
      ]).toEqual([undefined, undefined, undefined]);
      expect(docker.getContainer).toHaveBeenCalledWith("c-auth");
      expect((await lines()).map(({ action_type }) => action_type)).toEqual([
        "START",
        "STOP",
        "RESTART",
      ]);
      expect((await lines())[0]).toEqual({
        service_name: "ms_auth",
        action_type: "START",
        details: { target: "ms_auth" },
        performed_by: ANA,
      });
    });

    it("that Docker refuses, or on an unknown service, writes nothing", async () => {
      containerActions.stop.mockRejectedValue(new Error("is not running"));

      const refused = await control.stopMicroService(
        new RequestModel("tx", "ms_auth"),
        ANA,
      );
      const unknown = await control.startMicroService(
        new RequestModel("tx", "ms_auth_old"),
        ANA,
      );

      expect(refused.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(unknown.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await lines()).toEqual([]);
    });
  });

  describe("the audit log of a service", () => {
    it("gives its own lines, newest first, as many as asked", async () => {
      await logged("ms_auth", { key: "a.one" }, ANA, "2026-12-01T10:00:00Z");
      await logged("ms_auth", { key: "a.three" }, ANA, "2026-12-03T10:00:00Z");
      await logged("ms_auth", { key: "a.two" }, ANA, "2026-12-02T10:00:00Z");
      await logged("ms_other", { key: "b.one" }, ANA, "2026-12-04T10:00:00Z");

      const all = await auditOf("ms_auth");
      const last = await auditOf("ms_auth", 2);

      expect(all.data?.map(({ details }) => details.key)).toEqual([
        "a.three",
        "a.two",
        "a.one",
      ]);
      expect(all.totalCount).toBe(3);
      expect(last.data?.map(({ details }) => details.key)).toEqual([
        "a.three",
        "a.two",
      ]);
    });

    it("keeps lines written at the same time newest first by their order of writing", async () => {
      const sameTime = "2026-12-05T10:00:00Z";
      await logged("ms_auth", { key: "first" }, ANA, sameTime);
      await logged("ms_auth", { key: "second" }, ANA, sameTime);
      await logged("ms_auth", { key: "third" }, ANA, sameTime);

      const response = await auditOf("ms_auth", 2);

      expect(response.data?.map(({ details }) => details.key)).toEqual([
        "third",
        "second",
      ]);
    });

    it("names who acted when an account has that id, and keeps an older address as written", async () => {
      await logged("ms_auth", { key: "a.one" }, ANA, "2026-12-01T10:00:00Z");
      await logged("ms_auth", { key: "a.two" }, GONE, "2026-12-02T10:00:00Z");
      await logged(
        "ms_auth",
        { key: "a.three" },
        "ana@uni.edu",
        "2026-12-03T10:00:00Z",
      );

      const entries = (await auditOf("ms_auth")).data;

      expect(
        entries?.map(({ performedBy, performedByName }) => [
          performedBy,
          performedByName,
        ]),
      ).toEqual([
        ["ana@uni.edu", undefined],
        [GONE, undefined],
        [ANA, "Ana"],
      ]);
    });

    it("masks the value of a key that is secret today, even written in clear before", async () => {
      await setup.query(
        `INSERT INTO "${SCHEMA}".configurations
           (key, value, type, category, target_services, is_secret,
            created_at, updated_at)
         VALUES ('auth.api_key', '"x"', 'string', 'env', '{ms_auth}', true,
                 now(), now())`,
      );
      await logged(
        "ms_auth",
        { key: "auth.api_key", newValue: "k-123" },
        ANA,
        "2026-12-01T10:00:00Z",
      );
      await logged(
        "ms_auth",
        { key: "auth.timeout_ms", newValue: "250" },
        ANA,
        "2026-12-02T10:00:00Z",
      );

      const entries = (await auditOf("ms_auth")).data;

      expect(entries?.map(({ details }) => details.newValue)).toEqual([
        "250",
        SECRET_MASK,
      ]);
    });

    it("is refused without a service name", async () => {
      const response = await auditOf("");

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });
});
