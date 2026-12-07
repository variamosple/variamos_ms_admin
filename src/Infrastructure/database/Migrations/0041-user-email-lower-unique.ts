import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0041-user-email-lower-unique";

// One living account per address, whatever its case (EV-146 lot 1,
// AUTH-04, INF-15, AUTH-20). A deleted account keeps its address: it may
// share it with a living one, so the index leaves the deleted accounts out
export const USER_EMAIL_INDEX = "user_email_lower_key";

// The columns this migration reads; the shared "user" table is not created
// by the migrations, and the schemas of the tests have only its key
const NEEDED_COLUMNS = ["email", "is_deleted"];

/** Living accounts whose addresses, cleaned, are the same. */
export class DuplicateAddressesError extends Error {
  public constructor(groups: number, accounts: number) {
    super(
      `${MIGRATION}: ${groups} address(es) shared by ${accounts} living accounts, ` +
        "case and spaces aside. Mark the extra accounts deleted first " +
        "(EV-146 lot 1), then start again.",
    );
    this.name = "DuplicateAddressesError";
  }
}

async function hasColumns({
  sequelize,
  schema,
}: MigrationContext): Promise<boolean> {
  const [row] = await sequelize.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM information_schema.columns
      WHERE table_schema = :schema AND table_name = 'user'
        AND column_name IN (:columns)`,
    {
      replacements: { schema, columns: NEEDED_COLUMNS },
      type: QueryTypes.SELECT,
    },
  );
  return row?.count === NEEDED_COLUMNS.length;
}

// true when the index exists and is valid, false when a former CONCURRENTLY
// build failed and left it invalid, null when it does not exist
async function indexState({
  sequelize,
  schema,
}: MigrationContext): Promise<boolean | null> {
  const [row] = await sequelize.query<{ valid: boolean }>(
    `SELECT i.indisvalid AS "valid"
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = :schema AND c.relname = :name`,
    {
      replacements: { schema, name: USER_EMAIL_INDEX },
      type: QueryTypes.SELECT,
    },
  );
  return row ? row.valid : null;
}

/**
 * Refuses to go on while two living accounts share an address: the index
 * could not be built, and choosing which account to close is a decision,
 * not a migration. Then stores every living address cleaned (trimmed, in
 * lower case), as the code compares them, and builds the unique index
 * CONCURRENTLY, outside any transaction, so that the accounts stay writable
 * meanwhile. A build cut short leaves an invalid index, dropped and built
 * again on the next start.
 */
export const userEmailLowerUnique: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    if (!(await hasColumns(context))) {
      logger.info(
        `[MIGRATION] ${MIGRATION}: no addresses in this schema, nothing to index`,
      );
      return;
    }
    const cleaned = await sequelize.transaction(async (transaction) => {
      const [shared] = await sequelize.query<{
        groups: number;
        accounts: number;
      }>(
        `SELECT count(*)::int AS "groups",
                coalesce(sum("size"), 0)::int AS "accounts"
           FROM (SELECT count(*) AS "size" FROM "${schema}"."user"
                  WHERE NOT "is_deleted"
                  GROUP BY lower(btrim("email"))
                 HAVING count(*) > 1) AS "duplicates"`,
        { type: QueryTypes.SELECT, transaction },
      );
      if (shared && shared.groups > 0) {
        throw new DuplicateAddressesError(shared.groups, shared.accounts);
      }
      const rows = await sequelize.query(
        `UPDATE "${schema}"."user" SET "email" = lower(btrim("email"))
          WHERE NOT "is_deleted" AND "email" <> lower(btrim("email"))
         RETURNING 1`,
        { type: QueryTypes.SELECT, transaction },
      );
      return rows.length;
    });
    const state = await indexState(context);
    if (state === false) {
      await sequelize.query(
        `DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${USER_EMAIL_INDEX}"`,
      );
    }
    if (state !== true) {
      await sequelize.query(
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${USER_EMAIL_INDEX}"
           ON "${schema}"."user" (lower("email")) WHERE NOT "is_deleted"`,
      );
    }
    logger.info(
      `[MIGRATION] ${MIGRATION}: ${cleaned} address(es) cleaned, ${USER_EMAIL_INDEX} ready`,
    );
  },
  // Going back would let two accounts share an address: a new migration
  // would have to decide which one to keep
  down: refuseRollback("unique address index"),
};
