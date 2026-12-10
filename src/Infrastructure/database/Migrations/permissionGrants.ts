import { QueryTypes, type Transaction } from "sequelize";
import type { MigrationContext } from "./MigrationContext.js";

// Shared with the rest of the platform, not created by the baseline
const PERMISSION_TABLES = ["permission", "role", "role_permission"];

/**
 * Whether the schema has the permission tables: a schema of tests, or a
 * database without the shared tables, has none.
 */
export async function hasPermissionTables(
  { sequelize, schema }: MigrationContext,
  transaction: Transaction,
): Promise<boolean> {
  const [row] = await sequelize.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM unnest(ARRAY[:names]::text[]) AS t(n)
      WHERE to_regclass(format('%I.%I', :schema, t.n)) IS NOT NULL`,
    {
      replacements: { names: PERMISSION_TABLES, schema },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return row?.count === PERMISSION_TABLES.length;
}

/**
 * Creates the permissions whose name is missing and returns the names it
 * created, in the order given. There is no unique key on the name: one created by hand is kept,
 * never doubled, and its identifier is left to the sequence.
 */
export async function createMissingPermissions(
  { sequelize, schema }: MigrationContext,
  transaction: Transaction,
  names: readonly string[],
): Promise<string[]> {
  const rows = await sequelize.query<{ name: string }>(
    `INSERT INTO "${schema}"."permission" ("name")
     SELECT wanted."name"
       FROM unnest(ARRAY[:names]::text[]) WITH ORDINALITY AS wanted("name", "rank")
      WHERE NOT EXISTS (
        SELECT 1 FROM "${schema}"."permission" p WHERE p."name" = wanted."name")
      ORDER BY wanted."rank"
     RETURNING "name"`,
    {
      // In the order given, each name once
      replacements: { names: [...new Set(names)] },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return rows.map((row) => row.name);
}

/**
 * Creates the permission when it is missing, then gives it to every role
 * that holds the other one and not this one yet. Returns the number of
 * roles it was given to, or null when the schema has no permission tables
 * (a schema of tests, or a database without the shared tables).
 */
export async function grantPermissionAlongside(
  context: MigrationContext,
  transaction: Transaction,
  names: { permission: string; alongside: string },
): Promise<number | null> {
  if (!(await hasPermissionTables(context, transaction))) {
    return null;
  }
  const { sequelize, schema } = context;
  await createMissingPermissions(context, transaction, [names.permission]);
  const replacements = {
    permission: names.permission,
    alongside: names.alongside,
  };
  // Every role that holds the other permission, unless it has both
  const rows = await sequelize.query<{ role_id: number }>(
    `INSERT INTO "${schema}"."role_permission" ("role_id", "permission_id")
     SELECT DISTINCT holder."role_id", granted."id"
       FROM "${schema}"."role_permission" holder
       JOIN "${schema}"."permission" held
         ON held."id" = holder."permission_id"
        AND held."name" = :alongside
       JOIN "${schema}"."permission" granted ON granted."name" = :permission
      WHERE NOT EXISTS (
        SELECT 1 FROM "${schema}"."role_permission" already
         WHERE already."role_id" = holder."role_id"
           AND already."permission_id" = granted."id")
     RETURNING "role_id"`,
    { replacements, type: QueryTypes.SELECT, transaction },
  );
  return rows.length;
}
