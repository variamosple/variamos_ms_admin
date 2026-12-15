import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COUNTRY_CODE3_CHECK,
  CountryCode3Error,
  countryCode3Required,
} from "./0047-country-code3-required.js";

// Needs a disposable PostgreSQL, as Migrator.integration.test.ts
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMAS = ["t47_valid", "t47_null", "t47_format", "t47_none"];

describe.skipIf(!url)("0047-country-code3-required on PostgreSQL", () => {
  let sequelize: Sequelize;

  const up = (schema: string) =>
    countryCode3Required.up({
      context: { sequelize, schema },
      name: countryCode3Required.name,
    } as never);

  // The country table as production has it (fixtures/production-schema)
  const createCountries = async (schema: string, code3s: (string | null)[]) => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "${schema}"`);
    await sequelize.query(
      `CREATE TABLE "${schema}".country (
         code character varying(2) NOT NULL PRIMARY KEY,
         name character varying(64) NOT NULL,
         latitude numeric NOT NULL,
         longitude numeric NOT NULL,
         code3 character varying(3))`,
    );
    for (const [index, code3] of code3s.entries()) {
      await sequelize.query(
        `INSERT INTO "${schema}".country VALUES (:code, 'Country', 0, 0, :code3)`,
        {
          replacements: {
            code: String.fromCodePoint(65 + index).repeat(2),
            code3,
          },
        },
      );
    }
  };

  const insert = (schema: string, code3: string | null) =>
    sequelize.query(
      `INSERT INTO "${schema}".country VALUES ('ZZ', 'Zed', 0, 0, :code3)`,
      { replacements: { code3 } },
    );

  const columnOf = async (schema: string) => {
    const [column] = await sequelize.query<{ nullable: string }>(
      `SELECT is_nullable AS "nullable" FROM information_schema.columns
        WHERE table_schema = :schema AND table_name = 'country'
          AND column_name = 'code3'`,
      { replacements: { schema }, type: QueryTypes.SELECT },
    );
    const checks = await sequelize.query<{ name: string }>(
      `SELECT conname AS "name" FROM pg_constraint
        WHERE conrelid = :table::regclass AND contype = 'c'`,
      {
        replacements: { table: `"${schema}"."country"` },
        type: QueryTypes.SELECT,
      },
    );
    return {
      nullable: column?.nullable,
      checks: checks.map((check) => check.name),
    };
  };

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
    await sequelize.authenticate();
  });

  afterAll(async () => {
    for (const schema of SCHEMAS) {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await sequelize?.close();
  });

  it("makes code3 required, in three capital letters, once", async () => {
    await createCountries("t47_valid", ["COL", "FRA"]);

    await up("t47_valid");
    await up("t47_valid");

    expect(await columnOf("t47_valid")).toEqual({
      nullable: "NO",
      checks: [COUNTRY_CODE3_CHECK],
    });
    await expect(insert("t47_valid", null)).rejects.toThrow(/not-null/);
    for (const code3 of ["co", "CO", "C0L", "COLO"]) {
      await expect(insert("t47_valid", code3)).rejects.toThrow(
        code3.length > 3 ? /too long/ : new RegExp(COUNTRY_CODE3_CHECK),
      );
    }
    await insert("t47_valid", "ZED");
  });

  it("stops on a country without code3, and changes nothing", async () => {
    await createCountries("t47_null", ["COL", null, null]);

    const run = up("t47_null");

    await expect(run).rejects.toThrow(CountryCode3Error);
    await expect(run).rejects.toThrow(
      "0047-country-code3-required: 2 country row(s) without three capital letters in code3.",
    );
    expect(await columnOf("t47_null")).toEqual({ nullable: "YES", checks: [] });
  });

  it("stops on a code3 out of the format", async () => {
    await createCountries("t47_format", ["COL", "fra", "F1"]);

    await expect(up("t47_format")).rejects.toThrow(
      "2 country row(s) without three capital letters",
    );
    expect(await columnOf("t47_format")).toEqual({
      nullable: "YES",
      checks: [],
    });
  });

  it("does nothing on a schema without the code3 column", async () => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "t47_none" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "t47_none"`);
    await sequelize.query(
      `CREATE TABLE "t47_none".country ("code" varchar(2), "name" text)`,
    );

    await expect(up("t47_none")).resolves.toBeUndefined();
  });

  it("refuses to be reverted", async () => {
    await expect(
      countryCode3Required.down?.({
        context: { sequelize, schema: "t47_valid" },
        name: countryCode3Required.name,
      } as never),
    ).rejects.toThrow("cannot be reverted");
  });
});
