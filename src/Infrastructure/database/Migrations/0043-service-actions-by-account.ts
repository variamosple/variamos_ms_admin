import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";
import { hasUserColumns } from "./userColumns.js";

const MIGRATION = "0043-service-actions-by-account";

// The columns this migration reads; the shared "user" table is not created
// by the migrations, and the schemas of the tests have only its key
const NEEDED_COLUMNS = ["email", "is_deleted"];

/**
 * The actions on a service (start, stop, restart, configuration) recorded
 * the e-mail of who acted; they now record the identifier of the account
 * (EV-162, ADR-0038), and the screen shows its name. Older rows get the
 * identifier of the account that has that address, case and spaces aside:
 * the living one, or else the only deleted one. An address that matches no
 * account, or several deleted ones, stays until the purge of a year (INF-18).
 * One statement: a stop leaves every row as it was or rewritten.
 */
export const serviceActionsByAccount: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    if (!(await hasUserColumns(context, NEEDED_COLUMNS))) {
      logger.info(
        `[MIGRATION] ${MIGRATION}: no addresses in this schema, nothing to rewrite`,
      );
      return;
    }
    const rewritten = await sequelize.query(
      `UPDATE "${schema}"."microservice_audit_logs" AS l
          SET "performed_by" = m."user_id"
         FROM (SELECT a."id",
                      (array_agg(u."id"::text
                         ORDER BY coalesce(u."is_deleted", false)))[1]
                        AS "user_id",
                      count(*) FILTER (
                        WHERE NOT coalesce(u."is_deleted", false)) AS "living",
                      count(*) AS "accounts"
                 FROM "${schema}"."microservice_audit_logs" AS a
                 JOIN "${schema}"."user" AS u
                   ON lower(btrim(u."email")) = lower(btrim(a."performed_by"))
                WHERE a."performed_by" LIKE '%@%'
                GROUP BY a."id") AS m
        WHERE l."id" = m."id"
          AND (m."living" = 1 OR (m."living" = 0 AND m."accounts" = 1))
       RETURNING 1`,
      { type: QueryTypes.SELECT },
    );
    logger.info(
      `[MIGRATION] ${MIGRATION}: ${rewritten.length} action(s) now name the account by its identifier`,
    );
  },
  // Going back would write the addresses again
  down: refuseRollback("service actions by account"),
};
