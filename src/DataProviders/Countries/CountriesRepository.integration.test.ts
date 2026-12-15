import { readFileSync } from "node:fs";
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
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { CountriesRepositoryImpl } from "./CountriesRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_countries_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/**
 * The countries of the map and of the accounts on PostgreSQL (EV-94 V3c,
 * TST-BACK-03): ISO codes, coordinates read as numbers, one order.
 */
describe.skipIf(!url)("CountriesRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let countries: CountriesRepositoryImpl;

  const list = () => countries.getCountries(new RequestModel<void>("tx"));
  const codesOf = async () => (await list()).data?.map((c) => c.getCode());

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
    const { CountriesRepositoryImpl } = await import(
      "./CountriesRepository.js"
    );
    countries = new CountriesRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".country,
                "${SCHEMA}".page_visit CASCADE`,
    );
    // Written out of alphabetical order, as rows come back from a heap
    await setup.query(
      `INSERT INTO "${SCHEMA}".country (code, name, latitude, longitude, code3)
       VALUES ('FR', 'France', 46.2276, 2.2137, 'FRA'),
              ('CO', 'Colombia', 4.570868, -74.297333, 'COL'),
              ('AQ', 'Antarctica', -75.250973, -0.071389, 'ATA'),
              ('FJ', 'Fiji', -16.578193, 179.414413, 'FJI'),
              ('BR', 'Brazil', -14.235004, -51.92528, 'BRA')`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the list of countries", () => {
    it("gives every country with its codes, name and point", async () => {
      const response = await list();

      expect(response.errorCode).toBeUndefined();
      const colombia = response.data?.find((c) => c.getCode() === "CO");
      expect(colombia?.getCode3()).toBe("COL");
      expect(colombia?.getName()).toBe("Colombia");
      expect(response.data).toHaveLength(5);
    });

    it("reads the numeric coordinates as numbers, poles and the date line included", async () => {
      const response = await list();
      const point = (code: string) => {
        const country = response.data?.find((c) => c.getCode() === code);
        return [country?.getLatitude(), country?.getLongitude()];
      };

      expect(point("CO")).toEqual([4.570868, -74.297333]);
      expect(point("AQ")).toEqual([-75.250973, -0.071389]);
      expect(point("FJ")).toEqual([-16.578193, 179.414413]);
      expect(typeof point("FR")[0]).toBe("number");
    });

    it("comes in the order of the codes, whatever the order of writing", async () => {
      expect(await codesOf()).toEqual(["AQ", "BR", "CO", "FJ", "FR"]);

      // A row rewritten moves in the heap: the order stays the codes'
      await setup.query(
        `UPDATE "${SCHEMA}".country SET name = 'Brasil' WHERE code = 'BR'`,
      );
      expect(await codesOf()).toEqual(["AQ", "BR", "CO", "FJ", "FR"]);
    });

    it("cannot be broken by a country without its three letters (0047)", async () => {
      for (const code3 of [null, "col"]) {
        await expect(
          setup.query(
            `INSERT INTO "${SCHEMA}".country (code, name, latitude, longitude, code3)
             VALUES ('ZZ', 'Nowhere', 0, 0, :code3)`,
            { replacements: { code3 } },
          ),
        ).rejects.toThrow();
      }

      const response = await list();

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toHaveLength(5);
    });

    it("is empty without countries, not an error", async () => {
      await setup.query(`TRUNCATE "${SCHEMA}".country CASCADE`);

      const response = await list();

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toEqual([]);
    });
  });

  describe("the country of an account", () => {
    beforeEach(async () => {
      await setup.query(
        `INSERT INTO "${SCHEMA}"."user" (id, "user", name, email, country_code)
         VALUES ('u-ana', 'ana', 'Ana', 'ana@uni.edu', 'CO'),
                ('u-zoe', 'zoe', 'Zoe', 'zoe@uni.edu', NULL)`,
      );
    });

    const countryOf = (id: string) =>
      countries.getUserCountryCode(new RequestModel("tx", id));

    it("is the stored code of that account", async () => {
      const response = await countryOf("u-ana");

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toBe("CO");
    });

    it("is none for an account without a country, or an unknown account", async () => {
      expect((await countryOf("u-zoe")).data).toBeNull();
      const unknown = await countryOf("u-nobody");
      expect(unknown.errorCode).toBeUndefined();
      expect(unknown.data).toBeUndefined();
    });
  });
});
