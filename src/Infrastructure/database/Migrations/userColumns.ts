import { QueryTypes } from "sequelize";
import type { MigrationContext } from "./MigrationContext.js";

/**
 * Whether the shared "user" table of the schema has all these columns. The
 * migrations do not create that table, and the schemas of the tests have
 * only its key: a migration that reads other columns skips without them.
 */
export async function hasUserColumns(
  { sequelize, schema }: MigrationContext,
  columns: readonly string[],
): Promise<boolean> {
  const [row] = await sequelize.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM information_schema.columns
      WHERE table_schema = :schema AND table_name = 'user'
        AND column_name IN (:columns)`,
    {
      replacements: { schema, columns: [...columns] },
      type: QueryTypes.SELECT,
    },
  );
  return row?.count === columns.length;
}
