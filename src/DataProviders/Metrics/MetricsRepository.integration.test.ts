import { Sequelize } from "sequelize";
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
import { MetricsFilter } from "#src/Domain/Metrics/Entity/MetricsFilter.js";
import type { MetricsPeriod } from "#src/Domain/Metrics/Entity/MetricsPeriod.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { MetricsRepositoryImpl } from "./MetricsRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_metrics_repository";

// The statistics functions read the tables of other services, so the dump of
// the production schema leaves them out: here the migrations write them, over
// the shared tables they read (as Migrator.integration.test.ts)
const sharedTables = `
  CREATE TABLE "${SCHEMA}"."user" ("id" text PRIMARY KEY,
    "created_at" date NOT NULL DEFAULT current_date,
    "is_deleted" boolean NOT NULL DEFAULT false);
  CREATE TABLE "${SCHEMA}".page_visit ("page_id" varchar(48),
    "user_id" text, "visit_date" date NOT NULL, "country_code" varchar(2));`;

// The charts the page draws, and the older charts a filter can still ask for
const PAGE_CHARTS = [
  "overview",
  "content_overview",
  "visits_over_time",
  "activity_over_time",
  "top_visited_pages",
  "top_languages",
  "sign_ins",
  "sign_ins_by_hour",
  "new_accounts",
  "models_by_type",
  "yearly_visits",
  "visits_by_hour",
];
const OLDER_CHARTS = [
  "daily_visits",
  "daily_unique_visits",
  "monthly_visits",
  "monthly_active_users",
  "monthly_active_projects",
];

const SEPTEMBER: MetricsPeriod = {
  startDate: "2026-09-01",
  endDate: "2026-09-30",
};

interface Cell {
  day: number;
  hour: number;
  count: number;
}

/**
 * The statistics page on PostgreSQL (EV-94 V3c, TST-BACK-03): every chart
 * the repository can ask for exists with the arguments it gives, the bounds
 * of a period and its time zone, and the page kept a minute. The figures
 * themselves are tested with the migrations that write the functions.
 */
describe.skipIf(!url)("MetricsRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let Repository: typeof MetricsRepositoryImpl;
  let metrics: MetricsRepositoryImpl;
  let now = 0;

  const one = (id: string, period = SEPTEMBER) =>
    metrics.queryMetric(
      new RequestModel(
        "tx",
        new MetricsFilter(
          id,
          period.startDate,
          period.endDate,
          period.timeZone,
        ),
      ),
    );

  const page = (period?: MetricsPeriod) =>
    metrics.getMetrics(new RequestModel("tx", period));

  const visit = (page: string, day: string, userId = "u-ana") =>
    setup.query(
      `INSERT INTO "${SCHEMA}".page_visit (page_id, user_id, visit_date)
       VALUES (:page, :userId, :day)`,
      { replacements: { page, userId, day } },
    );

  const signIn = (occurredAt: string) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".admin_access_logs
         (occurred_at, event, outcome, user_id)
       VALUES (:occurredAt, 'sign-in', 'success', 'u-ana')`,
      { replacements: { occurredAt } },
    );

  const filledCells = (data: unknown) =>
    ((data as Cell[] | null) ?? []).filter(({ count }) => count > 0);

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(sharedTables);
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
    ({ MetricsRepositoryImpl: Repository } = await import(
      "./MetricsRepository.js"
    ));
  });

  beforeEach(async () => {
    now = 1_000_000;
    metrics = new Repository({ now: () => now });
    // The access journal is append-only: each test of the sign-ins reads
    // its own period
    await setup.query(`TRUNCATE "${SCHEMA}".page_visit`);
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the page", () => {
    it("gives every chart for a period, and for the last 30 days without one", async () => {
      const period = await page(SEPTEMBER);
      const lastDays = await page();

      expect(period.errorCode).toBeUndefined();
      expect(period.data?.map((metric) => metric.getId())).toEqual(PAGE_CHARTS);
      expect(lastDays.data?.map((metric) => metric.getId())).toEqual(
        PAGE_CHARTS,
      );
    });

    it("draws the hours of the grids in the zone asked, in UTC without one", async () => {
      const titleOf = async (period: MetricsPeriod) =>
        (await page(period)).data
          ?.find((metric) => metric.getId() === "sign_ins_by_hour")
          ?.getTitle();

      expect(await titleOf({ ...SEPTEMBER, timeZone: "America/Bogota" })).toBe(
        "Sign-ins by day and hour (America/Bogota)",
      );
      expect(await titleOf(SEPTEMBER)).toBe("Sign-ins by day and hour (UTC)");
    });

    it("is kept a minute for the same period and zone, then computed again", async () => {
      const visitsOf = async (period: MetricsPeriod) =>
        (await page(period)).data
          ?.find((metric) => metric.getId() === "top_visited_pages")
          ?.getData();
      await visit("home", "2026-09-10");
      const first = await visitsOf(SEPTEMBER);

      await visit("list", "2026-09-11");
      const kept = await visitsOf(SEPTEMBER);
      const otherZone = await visitsOf({ ...SEPTEMBER, timeZone: "UTC" });
      now += 60_001;
      const again = await visitsOf(SEPTEMBER);

      expect(first).toEqual([{ page: "home", count: 1 }]);
      expect(kept).toEqual(first);
      expect(otherZone).toHaveLength(2);
      expect(again).toHaveLength(2);
    });
  });

  describe("one chart", () => {
    it.each([...PAGE_CHARTS, ...OLDER_CHARTS])(
      "%s is read with the arguments the repository gives",
      async (id) => {
        const response = await one(id, {
          ...SEPTEMBER,
          timeZone: "Europe/Paris",
        });

        expect(response.errorCode).toBeUndefined();
        expect(response.data?.getId()).toBe(id);
      },
    );

    it("counts the first and the last day of the period, not the days around", async () => {
      await visit("home", "2026-08-31");
      await visit("home", "2026-09-01");
      await visit("home", "2026-09-30");
      await visit("home", "2026-10-01");

      const response = await one("daily_visits");

      expect(response.data?.getData()).toEqual([
        { page: "home", count: 1, date: "2026-09-01" },
        { page: "home", count: 1, date: "2026-09-30" },
      ]);
    });

    it("places a sign-in at its hour in the zone asked, and in UTC without a zone", async () => {
      // Thursday 10 September, 03:30 UTC: Wednesday 22:30 in Bogotá
      await signIn("2026-09-10T03:30:00Z");

      const utc = await one("sign_ins_by_hour");
      const bogota = await one("sign_ins_by_hour", {
        ...SEPTEMBER,
        timeZone: "America/Bogota",
      });

      expect(filledCells(utc.data?.getData())).toEqual([
        { day: 4, hour: 3, count: 1 },
      ]);
      expect(filledCells(bogota.data?.getData())).toEqual([
        { day: 3, hour: 22, count: 1 },
      ]);
    });

    it("keeps to the days of the period in the zone asked", async () => {
      const november = { startDate: "2026-11-01", endDate: "2026-11-30" };
      // 1 December 02:00 UTC is still 30 November in Bogotá
      await signIn("2026-12-01T02:00:00Z");

      const utc = await one("sign_ins_by_hour", november);
      const bogota = await one("sign_ins_by_hour", {
        ...november,
        timeZone: "America/Bogota",
      });

      expect(filledCells(utc.data?.getData())).toEqual([]);
      expect(filledCells(bogota.data?.getData())).toEqual([
        { day: 1, hour: 21, count: 1 },
      ]);
    });

    it("is refused for an id the page does not know, or without a filter", async () => {
      const unknown = await one("get_metrics");
      const empty = await metrics.queryMetric(
        new RequestModel("tx", undefined as unknown as MetricsFilter),
      );

      expect(unknown.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(empty.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });
});
