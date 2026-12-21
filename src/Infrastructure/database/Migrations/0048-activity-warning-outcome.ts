import logger from "#src/common/logger.js";
import { ACTIVITY_LOG_TABLE } from "./0005-admin-activity-logs.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0048-activity-warning-outcome";

const ACTIVITY_OUTCOME_CHECK = "admin_activity_logs_outcome_check";

// The outcomes the activity journal accepts once this migration ran
const ACTIVITY_OUTCOMES = ["success", "failed", "warning"] as const;

/**
 * Lets the activity journal hold "warning" lines: a security alert is
 * written at that level, no longer as a success (EV-88, EV88-journal-warn).
 * Only the check is replaced; no row is touched, so the append-only trigger
 * never fires. The table is locked for an instant while the rows are read
 * against the new check.
 */
export const activityWarningOutcome: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    const table = `"${schema}"."${ACTIVITY_LOG_TABLE}"`;
    const allowed = ACTIVITY_OUTCOMES.map((outcome) => `'${outcome}'`).join(
      ", ",
    );
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(
        `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS "${ACTIVITY_OUTCOME_CHECK}"`,
        { transaction },
      );
      await sequelize.query(
        `ALTER TABLE ${table} ADD CONSTRAINT "${ACTIVITY_OUTCOME_CHECK}"
           CHECK ("outcome" IN (${allowed}))`,
        { transaction },
      );
    });
    logger.info(
      `[MIGRATION] ${MIGRATION}: ${ACTIVITY_LOG_TABLE} accepts ${ACTIVITY_OUTCOMES.join(", ")}`,
    );
  },
  // Going back would fail on the warning lines, which may not be removed
  down: refuseRollback("activity warning outcome"),
};
