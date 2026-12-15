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
import { Visit } from "#src/Domain/Visit/Entity/Visit.js";
import { VisitUseCase } from "#src/Domain/Visit/UseCase/VisitUseCase.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { VisitRepositoryImpl } from "./VisitRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_visit_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

interface VisitRow {
  page_id: string;
  user_id: string | null;
  country_code: string | null;
  visit_date: string;
  visited_at: Date | null;
  organization: string | null;
}

/**
 * The visits of the pages on PostgreSQL (EV-94 V3c, TST-BACK-03): the day
 * and the quarter of hour the database gives them, and their country.
 */
describe.skipIf(!url)("VisitRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let visits: VisitRepositoryImpl;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const stored = () =>
    select<VisitRow>(
      `SELECT page_id, user_id, country_code, organization,
              to_char(visit_date, 'YYYY-MM-DD') AS visit_date, visited_at
         FROM "${SCHEMA}".page_visit ORDER BY page_id, user_id`,
    );

  const register = (pageId: string, userId: string, countryCode?: string) =>
    visits.registerVisit(
      new RequestModel("tx", new Visit(pageId, userId, countryCode)),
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
    const { VisitRepositoryImpl } = await import("./VisitRepository.js");
    visits = new VisitRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}".page_visit, "${SCHEMA}"."user",
                "${SCHEMA}".country CASCADE`,
    );
    await setup.query(
      `INSERT INTO "${SCHEMA}".country (code, name, latitude, longitude, code3)
       VALUES ('CO', 'Colombia', 4.570868, -74.297333, 'COL'),
              ('FR', 'France', 46.2276, 2.2137, 'FRA')`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  it("records the page, the visitor and the country, nothing else", async () => {
    const response = await register("models", "u-ana", "CO");

    expect(response.errorCode).toBeUndefined();
    expect(response.data).toMatchObject({ pageId: "models", userId: "u-ana" });
    expect(await stored()).toMatchObject([
      {
        page_id: "models",
        user_id: "u-ana",
        country_code: "CO",
        organization: "NO_DATA",
      },
    ]);
  });

  it("records a visit without a country as NULL, never an empty code", async () => {
    await register("models", "u-ana");
    await register("projects", "u-zoe", "");

    expect((await stored()).map((v) => v.country_code)).toEqual([null, null]);
  });

  it("keeps each visit, the same page and visitor twice included", async () => {
    await Promise.all([
      register("models", "u-ana", "CO"),
      register("models", "u-ana", "CO"),
      register("models", "u-zoe", "FR"),
    ]);

    expect(await stored()).toHaveLength(3);
  });

  it("dates the visit by the day in UTC, whatever the zone of the database", async () => {
    // The session of the model runs in UTC (Sequelize sets +00:00): the
    // default CURRENT_DATE is the UTC day, the one the charts read
    const before = Date.now();
    await register("models", "u-ana");
    const after = Date.now();

    const [visit] = await stored();
    const days = new Set(
      [before, after].map((t) => new Date(t).toISOString().slice(0, 10)),
    );
    expect(days.has(visit?.visit_date ?? "")).toBe(true);
  });

  it("times the visit to the quarter of hour it falls in, never later", async () => {
    const quarter = 15 * 60 * 1000;
    const before = Date.now();
    await register("models", "u-ana");
    const after = Date.now();

    const visitedAt = (await stored())[0]?.visited_at?.getTime() ?? Number.NaN;
    expect(visitedAt % quarter).toBe(0);
    // Its own quarter: the start of the quarter of before at the earliest,
    // the time of after at the latest
    expect(visitedAt).toBeGreaterThanOrEqual(before - (before % quarter));
    expect(visitedAt).toBeLessThanOrEqual(after);
  });

  it("refuses a visit without data, writing nothing", async () => {
    const response = await visits.registerVisit(new RequestModel("tx"));

    expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(await stored()).toEqual([]);
  });

  it("keeps a visit whose country is missing from the countries, without it (MET-23)", async () => {
    // A geolocation code or an account's code the table does not hold
    const response = await register("models", "u-ana", "ZZ");

    expect(response.errorCode).toBeUndefined();
    expect(await stored()).toMatchObject([
      { page_id: "models", user_id: "u-ana", country_code: null },
    ]);
  });

  it("holds a page name of 48 characters, the bound of its column and of the body", async () => {
    // A longer name is refused by visitBody (PAGE_ID_MAX), before the base
    const response = await register("p".repeat(48), "u-ana");

    expect(response.errorCode).toBeUndefined();
    expect((await stored())[0]?.page_id).toHaveLength(48);
  });

  describe("with the use case", () => {
    let useCase: VisitUseCase;

    beforeEach(async () => {
      const { CountriesRepositoryImpl } = await import(
        "../Countries/CountriesRepository.js"
      );
      // No geolocation service: a private address is never sent
      useCase = new VisitUseCase(visits, new CountriesRepositoryImpl());
      await setup.query(
        `INSERT INTO "${SCHEMA}"."user" (id, "user", name, email, country_code)
         VALUES ('u-ana', 'ana', 'Ana', 'ana@uni.edu', 'FR'),
                ('u-old', 'old', 'Old', 'old@uni.edu', 'SU')`,
      );
    });

    it("gives the visit the account's country", async () => {
      await useCase.registerVisit(
        new RequestModel("tx", new Visit("models", "u-ana")),
        "10.0.0.1",
      );

      expect((await stored())[0]?.country_code).toBe("FR");
    });

    it("keeps the visit of an account whose country the table lacks", async () => {
      // user.country_code has no foreign key: a former code can stay there
      const response = await useCase.registerVisit(
        new RequestModel("tx", new Visit("models", "u-old")),
        "10.0.0.1",
      );

      expect(response.errorCode).toBeUndefined();
      expect(await stored()).toMatchObject([
        { user_id: "u-old", country_code: null },
      ]);
    });
  });
});
