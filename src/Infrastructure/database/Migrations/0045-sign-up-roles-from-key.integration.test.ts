import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTECTED_ROLE_KEYS } from "#src/Domain/AccessControl/ProtectedRoles.js";
import { signUpRolesFromKey } from "./0045-sign-up-roles-from-key.js";
import { runMigrations } from "./Migrator.js";

// Needs a disposable PostgreSQL, as Migrator.integration.test.ts
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;

const S = "t45_sign_up";
// A database account of another service: it may write "user", nothing else
const SERVICE = "t45_other_service";
const KEY = PROTECTED_ROLE_KEYS.signUp;

describe.skipIf(!url)("0045-sign-up-roles-from-key on PostgreSQL", () => {
  let sequelize: Sequelize;
  let accounts = 0;

  const context = () => ({ sequelize, schema: S });

  const setKey = (value: string | null) =>
    value === null
      ? sequelize.query(
          `DELETE FROM "${S}"."configurations" WHERE "key" = :key`,
          { replacements: { key: KEY } },
        )
      : sequelize.query(
          `UPDATE "${S}"."configurations" SET "value" = CAST(:value AS jsonb)
            WHERE "key" = :key`,
          { replacements: { key: KEY, value } },
        );

  const keyRow = async () =>
    (
      await sequelize.query<{
        value: unknown;
        is_read_only: boolean;
        category: string;
      }>(
        `SELECT "value", "is_read_only", "category"
           FROM "${S}"."configurations" WHERE "key" = :key`,
        { replacements: { key: KEY }, type: QueryTypes.SELECT },
      )
    )[0];

  // Inserts a new account, as the given database account when there is one,
  // and gives back the roles the trigger gave it
  const signUp = async (as?: string) => {
    accounts += 1;
    const id = `account-${accounts}`;
    await sequelize.transaction(async (transaction) => {
      if (as) await sequelize.query(`SET LOCAL ROLE ${as}`, { transaction });
      await sequelize.query(`INSERT INTO "${S}"."user" ("id") VALUES (:id)`, {
        replacements: { id },
        transaction,
      });
    });
    return (
      await sequelize.query<{ role_id: number }>(
        `SELECT "role_id" FROM "${S}"."user_role" WHERE "user_id" = :id
          ORDER BY "role_id"`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )
    ).map((row) => row.role_id);
  };

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
    await sequelize.authenticate();
    await sequelize.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
    await sequelize.query(`DROP ROLE IF EXISTS ${SERVICE}`);
    await sequelize.query(`CREATE SCHEMA "${S}"`);
    // The shared tables, with the keys and references of production
    await sequelize.query(`CREATE TABLE "${S}"."user" ("id" text PRIMARY KEY)`);
    await sequelize.query(
      `CREATE TABLE "${S}"."role" ("id" serial PRIMARY KEY, "name" text NOT NULL)`,
    );
    await sequelize.query(
      `CREATE TABLE "${S}"."permission" ("id" serial PRIMARY KEY, "name" text NOT NULL)`,
    );
    await sequelize.query(
      `CREATE TABLE "${S}"."role_permission" ("role_id" int, "permission_id" int)`,
    );
    await sequelize.query(
      `CREATE TABLE "${S}"."user_role" (
         "user_id" text NOT NULL REFERENCES "${S}"."user" ("id"),
         "role_id" int NOT NULL REFERENCES "${S}"."role" ("id"),
         PRIMARY KEY ("user_id", "role_id"))`,
    );
    await sequelize.query(
      `INSERT INTO "${S}"."role" ("id", "name")
         SELECT n, 'Role ' || n FROM generate_series(1, 7) AS n`,
    );
    const connection = new Sequelize(url as string, { logging: false });
    try {
      await runMigrations(connection, S);
    } finally {
      await connection.close();
    }
    await sequelize.query(`CREATE ROLE ${SERVICE} NOLOGIN`);
    await sequelize.query(`GRANT USAGE ON SCHEMA "${S}" TO ${SERVICE}`);
    await sequelize.query(`GRANT INSERT ON "${S}"."user" TO ${SERVICE}`);
  });

  afterAll(async () => {
    await sequelize?.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
    await sequelize?.query(`DROP ROLE IF EXISTS ${SERVICE}`);
    await sequelize?.close();
  });

  it("gives a new account the roles of the key, 2 and 3 as before", async () => {
    expect((await keyRow())?.value).toEqual([2, 3]);
    expect(await signUp()).toEqual([2, 3]);
  });

  it("follows the key, each role id once, and leaves out what is not one", async () => {
    await setKey('[3, 3, 7, "2", 0, -1, 1.5, 2147483648, null]');

    expect(await signUp()).toEqual([3, 7]);

    await setKey("[2, 3]");
  });

  it.each([
    ["not a list", '{"roles": [2, 3]}'],
    ["an empty list", "[]"],
    ["missing", null],
  ])(
    "still creates the account, with no role, when the key is %s",
    async (_case, value) => {
      await setKey(value);

      expect(await signUp()).toEqual([]);

      await signUpRolesFromKey.up({
        name: signUpRolesFromKey.name,
        context: context(),
      });
      await setKey("[2, 3]");
    },
  );

  it("gives the roles to an account of another service, which cannot read the configuration", async () => {
    await expect(
      sequelize.transaction(async (transaction) => {
        await sequelize.query(`SET LOCAL ROLE ${SERVICE}`, { transaction });
        await sequelize.query(`SELECT 1 FROM "${S}"."configurations"`, {
          transaction,
        });
      }),
    ).rejects.toThrow("permission denied");

    expect(await signUp(SERVICE)).toEqual([2, 3]);
  });

  it("runs with the rights of its owner and a fixed search_path", async () => {
    const [fn] = await sequelize.query<{
      prosecdef: boolean;
      proconfig: string[];
    }>(
      `SELECT p.prosecdef, p.proconfig FROM pg_proc p
        WHERE p.pronamespace = :schema::regnamespace
          AND p.proname = 'insert_user_role'`,
      { replacements: { schema: S }, type: QueryTypes.SELECT },
    );

    expect(fn).toEqual({
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, pg_temp"],
    });
  });

  it("adds the key back where it is missing, as in the copy of the kit, and keeps one already there", async () => {
    await setKey(null);

    await signUpRolesFromKey.up({
      name: signUpRolesFromKey.name,
      context: context(),
    });

    expect(await keyRow()).toEqual({
      value: [2, 3],
      is_read_only: true,
      category: "security",
    });
    expect(await signUp()).toEqual([2, 3]);

    await setKey("[3]");
    await signUpRolesFromKey.up({
      name: signUpRolesFromKey.name,
      context: context(),
    });

    expect((await keyRow())?.value).toEqual([3]);
    await setKey("[2, 3]");
  });

  it("cannot be reverted", async () => {
    await expect(
      signUpRolesFromKey.down?.({
        name: signUpRolesFromKey.name,
        context: context(),
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});
