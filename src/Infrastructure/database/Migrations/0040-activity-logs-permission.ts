import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";
import { grantPermissionAlongside } from "./permissionGrants.js";

const MIGRATION = "0040-activity-logs-permission";

// Opens the activity journal (JournalV1Router); no migration created it, so
// the journal could be opened by nobody in a database built from them
// (EV-147 lot 4, DOC-04)
export const ACTIVITY_LOGS_PERMISSION = "activity-logs::query";

// Whoever may list the accounts may read what they did (decision of
// 2026-12-06, D-activity-logs)
export const USERS_QUERY_PERMISSION = "users::query";

/**
 * Creates the journal permission when it is missing and gives it to every
 * role that may list the accounts, once. In one transaction: a stop leaves
 * neither a permission without its roles nor half of the roles.
 */
export const activityLogsPermission: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const granted = await context.sequelize.transaction((transaction) =>
      grantPermissionAlongside(context, transaction, {
        permission: ACTIVITY_LOGS_PERMISSION,
        alongside: USERS_QUERY_PERMISSION,
      }),
    );
    logger.info(
      granted === null
        ? `[MIGRATION] ${MIGRATION}: no permission tables in this schema, ${ACTIVITY_LOGS_PERMISSION} to create in the Permissions page`
        : `[MIGRATION] ${MIGRATION}: ${ACTIVITY_LOGS_PERMISSION} ready, granted to ${granted} role(s) holding ${USERS_QUERY_PERMISSION}`,
    );
  },
  // Reverting would take the permission from roles an administrator gave it to
  down: refuseRollback("activity logs permission"),
};
