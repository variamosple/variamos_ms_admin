import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0046-role-permission-unique-names";

// One role and one permission per name (EV-94 V3c, AUTH-03, ADM-N24). The
// names are compared as the domain compares them, case included: the rule of
// Role fixes the case of each letter, and permission_name_format allows only
// lower case, so two valid names never differ by their case alone
export const UNIQUE_NAMES = [
  { table: "role", index: "role_name_key" },
  { table: "permission", index: "permission_name_key" },
] as const;

/** Rows of one table that share a name. */
export class DuplicateNamesError extends Error {
  public constructor(table: string, groups: number, rows: number) {
    super(
      `${MIGRATION}: ${groups} name(s) shared by ${rows} rows of ${table}. ` +
        "Which one to keep is a decision: merge them by hand first " +
        "(their accounts and permissions), then start again.",
    );
    this.name = "DuplicateNamesError";
  }
}

async function hasTable(
  { sequelize, schema }: MigrationContext,
  table: string,
): Promise<boolean> {
  const [row] = await sequelize.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM information_schema.columns
      WHERE table_schema = :schema AND table_name = :table
        AND column_name = 'name'`,
    { replacements: { schema, table }, type: QueryTypes.SELECT },
  );
  return row?.count === 1;
}

// true when the index exists and is valid, false when a former CONCURRENTLY
// build failed and left it invalid, null when it does not exist
async function indexState(
  { sequelize, schema }: MigrationContext,
  index: string,
): Promise<boolean | null> {
  const [row] = await sequelize.query<{ valid: boolean }>(
    `SELECT i.indisvalid AS "valid"
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = :schema AND c.relname = :index`,
    { replacements: { schema, index }, type: QueryTypes.SELECT },
  );
  return row ? row.valid : null;
}

async function refuseDuplicates(
  { sequelize, schema }: MigrationContext,
  table: string,
): Promise<void> {
  const [shared] = await sequelize.query<{ groups: number; rows: number }>(
    `SELECT count(*)::int AS "groups", coalesce(sum("size"), 0)::int AS "rows"
       FROM (SELECT count(*) AS "size" FROM "${schema}"."${table}"
              WHERE "name" IS NOT NULL
              GROUP BY "name" HAVING count(*) > 1) AS "duplicates"`,
    { type: QueryTypes.SELECT },
  );
  if (shared && shared.groups > 0) {
    throw new DuplicateNamesError(table, shared.groups, shared.rows);
  }
}

/**
 * Refuses to go on while two roles, or two permissions, share a name: the
 * index could not be built, and which row to keep is a decision, not a
 * migration. Then builds each unique index CONCURRENTLY, outside any
 * transaction, so that roles and permissions stay writable meanwhile. A
 * build cut short leaves an invalid index, dropped and built again on the
 * next start. The repositories turn a refused name into DUPLICATE_ENTITY.
 */
export const roleAndPermissionUniqueNames: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    for (const { table, index } of UNIQUE_NAMES) {
      if (!(await hasTable(context, table))) {
        logger.info(`[MIGRATION] ${MIGRATION}: no ${table} names to index`);
        continue;
      }
      await refuseDuplicates(context, table);
      const state = await indexState(context, index);
      if (state === false) {
        await sequelize.query(
          `DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${index}"`,
        );
      }
      if (state !== true) {
        await sequelize.query(
          `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${index}"
             ON "${schema}"."${table}" ("name")`,
        );
      }
      logger.info(`[MIGRATION] ${MIGRATION}: ${index} ready`);
    }
  },
  // Going back would let two roles or two permissions share a name
  down: refuseRollback("unique role and permission names"),
};
