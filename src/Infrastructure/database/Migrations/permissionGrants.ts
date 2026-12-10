import { QueryTypes, type Transaction } from "sequelize";
import type { MigrationContext } from "./MigrationContext.js";

// Shared with the rest of the platform, not created by the baseline
const PERMISSION_TABLES = ["permission", "role", "role_permission"];

/**
 * Creates the permission when it is missing, then gives it to every role
 * that holds the other one and not this one yet. Returns the number of
 * roles it was given to, or null when the schema has no permission tables
 * (a schema of tests, or a database without the shared tables).
 */
export async function grantPermissionAlongside(
  { sequelize, schema }: MigrationContext,
  transaction: Transaction,
  names: { permission: string; alongside: string },
): Promise<number | null> {
  for (const table of PERMISSION_TABLES) {
    const [row] = await sequelize.query<{ exists: boolean }>(
      "SELECT to_regclass(:name) IS NOT NULL AS exists",
      {
        replacements: { name: `"${schema}"."${table}"` },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    if (!row?.exists) {
      return null;
    }
  }
  const replacements = {
    permission: names.permission,
    alongside: names.alongside,
  };
  // No unique key on the name: one created by hand is kept, not doubled
  await sequelize.query(
    `INSERT INTO "${schema}"."permission" ("name")
     SELECT :permission
      WHERE NOT EXISTS (
        SELECT 1 FROM "${schema}"."permission" WHERE "name" = :permission)`,
    { replacements, transaction },
  );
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
