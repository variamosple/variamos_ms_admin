import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0039-foreign-key-indexes";

interface IndexSpec {
  name: string;
  table: string;
  columns: string[];
}

// The columns a bug page, the list of bugs or the deletion of an account
// read row by row without an index (EV-148, INF-17)
export const FOREIGN_KEY_INDEXES: readonly IndexSpec[] = [
  {
    name: "bug_attachments_bug_id_idx",
    table: "bug_attachments",
    columns: ["bug_id"],
  },
  {
    name: "bug_status_logs_bug_id_idx",
    table: "bug_status_logs",
    columns: ["bug_id"],
  },
  {
    name: "bug_status_logs_operator_id_idx",
    table: "bug_status_logs",
    columns: ["operator_id"],
  },
  { name: "bug_notes_bug_id_idx", table: "bug_notes", columns: ["bug_id"] },
  {
    name: "bug_notes_author_id_idx",
    table: "bug_notes",
    columns: ["author_id"],
  },
  {
    name: "bug_assignees_assigned_by_idx",
    table: "bug_assignees",
    columns: ["assigned_by"],
  },
  {
    name: "password_reset_tokens_user_id_idx",
    table: "password_reset_tokens",
    columns: ["user_id"],
  },
  {
    name: "user_mfa_trusted_device_user_id_idx",
    table: "user_mfa_trusted_device",
    columns: ["user_id"],
  },
  // The filter and the order of the list of bugs, and its creator
  {
    name: "bugs_status_created_at_idx",
    table: "bugs",
    columns: ["status", "created_at"],
  },
  { name: "bugs_created_by_id_idx", table: "bugs", columns: ["created_by_id"] },
];

// Indexes of the baseline that repeat the index of a UNIQUE constraint
export const DUPLICATE_INDEXES: readonly IndexSpec[] = [
  { name: "idx_configurations_key", table: "configurations", columns: ["key"] },
  {
    name: "idx_password_reset_tokens_hash",
    table: "password_reset_tokens",
    columns: ["token_hash"],
  },
];

const quoted = (columns: string[]) =>
  columns.map((column) => `"${column}"`).join(", ");

// true when the index exists and is valid, false when a former CONCURRENTLY
// build failed and left it invalid, null when it does not exist
async function indexState(
  { sequelize, schema }: MigrationContext,
  name: string,
): Promise<boolean | null> {
  const [row] = await sequelize.query<{ valid: boolean }>(
    `SELECT i.indisvalid AS "valid"
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = :schema AND c.relname = :name`,
    { replacements: { schema, name }, type: QueryTypes.SELECT },
  );
  return row ? row.valid : null;
}

// A valid UNIQUE index on this one column, other than the duplicate itself
async function uniquelyIndexed(
  { sequelize, schema }: MigrationContext,
  { name, table, columns }: IndexSpec,
): Promise<boolean> {
  const [row] = await sequelize.query<{ covered: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_class x ON x.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
        WHERE n.nspname = :schema AND t.relname = :table
          AND x.relname <> :name AND i.indisunique AND i.indisvalid
          AND i.indnkeyatts = 1 AND a.attname = :column
     ) AS "covered"`,
    {
      replacements: { schema, table, name, column: columns[0] },
      type: QueryTypes.SELECT,
    },
  );
  return row?.covered ?? false;
}

/**
 * Indexes the foreign keys and the filter of the bugs, and drops two
 * duplicates. CONCURRENTLY, outside any transaction: the tables stay
 * writable while an index is built. A build cut short leaves an invalid
 * index, dropped and built again on the next start; IF NOT EXISTS makes a
 * second run change nothing.
 */
export const foreignKeyIndexes: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    let built = 0;
    for (const index of FOREIGN_KEY_INDEXES) {
      const state = await indexState(context, index.name);
      if (state === true) continue;
      if (state === false) {
        await sequelize.query(
          `DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${index.name}"`,
        );
      }
      await sequelize.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index.name}"
           ON "${schema}"."${index.table}" (${quoted(index.columns)})`,
      );
      built++;
    }
    let dropped = 0;
    for (const index of DUPLICATE_INDEXES) {
      if ((await indexState(context, index.name)) === null) continue;
      // Never the only index of the column
      if (!(await uniquelyIndexed(context, index))) {
        logger.warn(
          `[MIGRATION] ${MIGRATION}: ${index.name} kept, no UNIQUE index on ${index.table}.${index.columns[0]}`,
        );
        continue;
      }
      await sequelize.query(
        `DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${index.name}"`,
      );
      dropped++;
    }
    logger.info(
      `[MIGRATION] ${MIGRATION}: ${built} index(es) built, ${dropped} duplicate(s) dropped`,
    );
  },
  // Going back would only slow the reads down: a new migration does it
  down: refuseRollback("foreign key indexes"),
};
