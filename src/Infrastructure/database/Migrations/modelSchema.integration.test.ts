import { readFileSync } from "node:fs";
import {
  type Model,
  type ModelAttributeColumnOptions,
  type ModelStatic,
  QueryTypes,
  Sequelize,
} from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BugModel } from "#src/DataProviders/Bug/Bug.js";
import { BugAttachmentModel } from "#src/DataProviders/Bug/BugAttachment.js";
import { BugLogModel } from "#src/DataProviders/Bug/BugLog.js";
import { BugNoteModel } from "#src/DataProviders/Bug/BugNote.js";
import { ConfigurationModel } from "#src/DataProviders/Configuration/Configuration.js";
import { CountryModel } from "#src/DataProviders/Countries/Country.js";
import { MicroServiceAuditLogModel } from "#src/DataProviders/MicroService/MicroServiceAuditLogModel.js";
import { MicroServiceDailyStatsModel } from "#src/DataProviders/MicroService/MicroServiceDailyStatsModel.js";
import { MicroServiceHealthLogModel } from "#src/DataProviders/MicroService/MicroServiceHealthLogModel.js";
import { PermissionModel } from "#src/DataProviders/Permission/Permission.js";
import { RoleModel } from "#src/DataProviders/Role/Role.js";
import { RolePermissionModel } from "#src/DataProviders/Role/RolePermission.js";
import { UserModel } from "#src/DataProviders/User/User.js";
import { UserRoleModel } from "#src/DataProviders/User/UserRole.js";
import { VisitModel } from "#src/DataProviders/Visit/Visit.js";
import { runMigrations } from "./Migrator.js";

// Every model of the admin finds its table and its columns, of the type and
// nullability it declares, once the migrations have run (EV-79, lot 5). A
// column added to a model without a migration fails here, before production.
// Same database as Migrator.integration.test.ts (README-tests.md).
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;

// The tables the migrations create (0001-baseline and later)
const MODULE_MODELS: ModelStatic<Model>[] = [
  BugModel,
  BugAttachmentModel,
  BugLogModel,
  BugNoteModel,
  ConfigurationModel,
  MicroServiceHealthLogModel,
  MicroServiceDailyStatsModel,
  MicroServiceAuditLogModel,
];
// The central tables, that no migration creates (ADR-0035): they come from
// the structure of production
const CENTRAL_MODELS: ModelStatic<Model>[] = [
  CountryModel,
  PermissionModel,
  RoleModel,
  RolePermissionModel,
  UserModel,
  UserRoleModel,
  VisitModel,
];

// The PostgreSQL types (udt_name) each Sequelize type may be stored in
const STORED_AS: Record<string, readonly string[]> = {
  BIGINT: ["int8"],
  BOOLEAN: ["bool"],
  DATE: ["timestamptz", "timestamp"],
  DATEONLY: ["date"],
  DECIMAL: ["numeric"],
  INTEGER: ["int4"],
  JSONB: ["jsonb"],
  NUMBER: ["int2", "int4", "int8", "numeric", "float4", "float8"],
  STRING: ["varchar", "text"],
  TEXT: ["text", "varchar"],
  TIMESTAMP: ["timestamptz", "timestamp"],
  UUID: ["uuid"],
};

interface Column {
  column_name: string;
  udt_name: string;
  is_nullable: "YES" | "NO";
}

interface ModelColumn {
  field: string;
  type: { key: string; type?: { key: string }; values?: readonly string[] };
  allowNull?: boolean;
}

const declaredColumns = (model: ModelStatic<Model>): ModelColumn[] =>
  Object.values(model.getAttributes()).map(
    (attribute: ModelAttributeColumnOptions & { field?: string }) => ({
      field: attribute.field ?? "",
      // A type may be given by its name ("TIMESTAMP")
      type:
        typeof attribute.type === "string"
          ? { key: attribute.type.toUpperCase() }
          : (attribute.type as ModelColumn["type"]),
      allowNull: attribute.allowNull,
    }),
  );

// Why the column cannot hold the type of the model, or null when it can.
// labels: the values of the enum type of the column, for an ENUM
const typeDifference = (
  type: ModelColumn["type"],
  udt: string,
  labels: readonly string[],
): string | null => {
  if (type.key === "ENUM") {
    const same = JSON.stringify(labels) === JSON.stringify(type.values ?? []);
    return same ? null : `enum ${labels.join(",")} in the database`;
  }
  if (type.key === "ARRAY") {
    const element = STORED_AS[type.type?.key ?? ""] ?? [];
    return element.some((stored) => `_${stored}` === udt)
      ? null
      : `${udt} for an array of ${type.type?.key}`;
  }
  const stored = STORED_AS[type.key];
  if (!stored) return `type ${type.key} unknown to this test`;
  return stored.includes(udt) ? null : `${udt} for ${type.key}`;
};

// What the column lacks for the attribute of the model
const columnDifferences = (
  { type, allowNull }: Omit<ModelColumn, "field">,
  column: Column,
  labels: readonly string[],
): string[] => {
  const found: string[] = [];
  const wrongType = typeDifference(type, column.udt_name, labels);
  if (wrongType) found.push(wrongType);
  // A value the model requires is required by the table too: else a row the
  // model reads may hold a null it does not expect
  if (allowNull === false && column.is_nullable === "YES") {
    found.push("nullable, the model requires it");
  }
  return found;
};

describe.skipIf(!url)("Models against the schema after the migrations", () => {
  let sequelize: Sequelize;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown>,
  ) => sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT });

  // One connection per run, as in Migrator.integration.test.ts
  const migrate = async (schema: string) => {
    const connection = new Sequelize(url as string, { logging: false });
    try {
      return await runMigrations(connection, schema);
    } finally {
      await connection.close();
    }
  };

  const enumLabels = async (schema: string, type: string) =>
    (
      await select<{ label: string }>(
        `SELECT e.enumlabel AS "label" FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = :type AND t.typnamespace = :schema::regnamespace
          ORDER BY e.enumsortorder`,
        { schema, type },
      )
    ).map(({ label }) => label);

  // What the table lacks for the model; empty when they agree
  const differences = async (
    schema: string,
    table: string,
    declared: ModelColumn[],
  ): Promise<string[]> => {
    const columns = new Map(
      (
        await select<Column>(
          `SELECT column_name, udt_name, is_nullable
             FROM information_schema.columns
            WHERE table_schema = :schema AND table_name = :table`,
          { schema, table },
        )
      ).map((column) => [column.column_name, column]),
    );
    if (columns.size === 0) return [`${table}: no table`];
    const found: string[] = [];
    for (const { field, type, allowNull } of declared) {
      const column = columns.get(field);
      const at = `${table}.${field}`;
      if (!column) {
        found.push(`${at}: no column`);
        continue;
      }
      const labels =
        type.key === "ENUM" ? await enumLabels(schema, column.udt_name) : [];
      found.push(
        ...columnDifferences({ type, allowNull }, column, labels).map(
          (difference) => `${at}: ${difference}`,
        ),
      );
    }
    return found;
  };

  const check = async (schema: string, models: ModelStatic<Model>[]) => {
    const found: string[] = [];
    for (const model of models) {
      found.push(
        ...(await differences(schema, model.tableName, declaredColumns(model))),
      );
    }
    return found;
  };

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
    await sequelize.authenticate();

    // From nothing, as a new database: the shared user table reduced to its key
    await sequelize.query(`DROP SCHEMA IF EXISTS "t79_fresh" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "t79_fresh"`);
    await sequelize.query(
      `CREATE TABLE "t79_fresh"."user" ("id" text PRIMARY KEY)`,
    );
    await migrate("t79_fresh");

    // From production at migration 0045, history included: only the
    // migrations written since then run, as they will in production
    await sequelize.query(`DROP SCHEMA IF EXISTS "t79_prod" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "t79_prod"`);
    await sequelize.query(
      readFileSync(
        new URL("./fixtures/production-schema-2026-12-13.sql", import.meta.url),
        "utf8",
      ).replaceAll("variamos.", `"t79_prod".`),
    );
    await migrate("t79_prod");
  });

  afterAll(async () => {
    await sequelize?.close();
  });

  it("gives the module models their tables from an empty schema", async () => {
    expect(await check("t79_fresh", MODULE_MODELS)).toEqual([]);
  });

  it("gives every model its table on the structure of production", async () => {
    expect(
      await check("t79_prod", [...MODULE_MODELS, ...CENTRAL_MODELS]),
    ).toEqual([]);
  });

  it("finds a column a model gains without a migration", async () => {
    const declared = [
      ...declaredColumns(UserModel),
      { field: "nickname", type: { key: "TEXT" } },
    ];
    expect(await differences("t79_prod", "user", declared)).toEqual([
      "user.nickname: no column",
    ]);
  });

  it("finds a type or a nullability the table does not have", async () => {
    expect(
      await differences("t79_prod", "country", [
        { field: "code", type: { key: "UUID" } },
        { field: "name", type: { key: "GEOMETRY" } },
      ]),
    ).toEqual([
      "country.code: varchar for UUID",
      "country.name: type GEOMETRY unknown to this test",
    ]);
    expect(
      await differences("t79_prod", "user", [
        { field: "country_code", type: { key: "TEXT" }, allowNull: false },
      ]),
    ).toEqual(["user.country_code: nullable, the model requires it"]);
    expect(await differences("t79_prod", "no_such_table", [])).toEqual([
      "no_such_table: no table",
    ]);
  });
});
