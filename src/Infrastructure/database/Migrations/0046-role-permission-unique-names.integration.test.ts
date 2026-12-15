import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DuplicateNamesError,
  roleAndPermissionUniqueNames,
  UNIQUE_NAMES,
} from "./0046-role-permission-unique-names.js";

// Needs a disposable PostgreSQL, as Migrator.integration.test.ts
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const TABLES = ["role", "permission"] as const;
const SCHEMAS = ["t46_unique", "t46_shared", "t46_invalid", "t46_none"];

describe.skipIf(!url)("0046-role-permission-unique-names on PostgreSQL", () => {
  let sequelize: Sequelize;

  const up = (schema: string) =>
    roleAndPermissionUniqueNames.up({
      context: { sequelize, schema },
      name: roleAndPermissionUniqueNames.name,
    } as never);

  // The two shared tables, keyed as in production, with the names given
  const createTables = async (
    schema: string,
    names: { role?: string[]; permission?: string[] } = {},
  ) => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "${schema}"`);
    for (const table of TABLES) {
      await sequelize.query(
        `CREATE TABLE "${schema}"."${table}" ("id" serial PRIMARY KEY, "name" text)`,
      );
      const stored = names[table] ?? [];
      for (const name of stored) {
        await sequelize.query(
          `INSERT INTO "${schema}"."${table}" ("name") VALUES (:name)`,
          { replacements: { name } },
        );
      }
    }
  };

  const indexesOf = (schema: string) =>
    sequelize.query<{ name: string; valid: boolean; definition: string }>(
      `SELECT c.relname AS "name", i.indisvalid AS "valid",
              pg_get_indexdef(i.indexrelid) AS "definition"
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = :schema::regnamespace
          AND c.relname IN (:names)
        ORDER BY c.relname`,
      {
        replacements: { schema, names: UNIQUE_NAMES.map((u) => u.index) },
        type: QueryTypes.SELECT,
      },
    );

  const insert = (schema: string, table: string, name: string) =>
    sequelize.query(
      `INSERT INTO "${schema}"."${table}" ("name") VALUES (:name)`,
      { replacements: { name } },
    );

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

  it("builds one unique index per table, on the name as stored", async () => {
    await createTables("t46_unique", {
      role: ["Admin", "Teacher", null as never],
      permission: ["bugs::query", "bugs::update"],
    });

    await up("t46_unique");
    // Run again: nothing to do, no error
    await up("t46_unique");

    expect(await indexesOf("t46_unique")).toEqual([
      {
        name: "permission_name_key",
        valid: true,
        definition:
          "CREATE UNIQUE INDEX permission_name_key ON t46_unique.permission USING btree (name)",
      },
      {
        name: "role_name_key",
        valid: true,
        definition:
          "CREATE UNIQUE INDEX role_name_key ON t46_unique.role USING btree (name)",
      },
    ]);
    await expect(insert("t46_unique", "role", "Admin")).rejects.toMatchObject({
      name: "SequelizeUniqueConstraintError",
      parent: { constraint: "role_name_key" },
    });
    await expect(
      insert("t46_unique", "permission", "bugs::query"),
    ).rejects.toMatchObject({ parent: { constraint: "permission_name_key" } });
    // Compared as the domain compares them: the case counts
    await insert("t46_unique", "role", "ADMIN");
    // A role without a name is no duplicate
    await insert("t46_unique", "role", null as never);
  });

  it("refuses while two rows share a name, and changes nothing", async () => {
    await createTables("t46_shared", {
      role: ["Admin", "Teacher"],
      permission: [
        "bugs::query",
        "bugs::query",
        "bugs::update",
        "bugs::update",
      ],
    });

    const run = up("t46_shared");

    await expect(run).rejects.toBeInstanceOf(DuplicateNamesError);
    await expect(run).rejects.toThrow(
      "2 name(s) shared by 4 rows of permission",
    );
    // The roles come first: their index is built, the permissions get none
    expect((await indexesOf("t46_shared")).map(({ name }) => name)).toEqual([
      "role_name_key",
    ]);
    const [{ count } = { count: 0 }] = await sequelize.query<{
      count: number;
    }>(`SELECT count(*)::int AS "count" FROM "t46_shared"."permission"`, {
      type: QueryTypes.SELECT,
    });
    expect(count).toBe(4);
  });

  it("builds again an index left invalid by a build cut short", async () => {
    await createTables("t46_invalid", { role: ["Admin", "Admin"] });
    // A former build that failed on the duplicate leaves an invalid index
    await expect(
      sequelize.query(
        `CREATE UNIQUE INDEX CONCURRENTLY "role_name_key"
           ON "t46_invalid"."role" ("name")`,
      ),
    ).rejects.toThrow();
    expect(await indexesOf("t46_invalid")).toMatchObject([{ valid: false }]);
    // The duplicate merged by hand
    await sequelize.query(`DELETE FROM "t46_invalid"."role" WHERE "id" = 2`);

    await up("t46_invalid");

    expect(await indexesOf("t46_invalid")).toMatchObject([
      { name: "permission_name_key", valid: true },
      { name: "role_name_key", valid: true },
    ]);
  });

  it("skips a schema without the shared tables", async () => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "t46_none" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "t46_none"`);

    await up("t46_none");

    expect(await indexesOf("t46_none")).toEqual([]);
  });
});
