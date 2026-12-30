import { QueryTypes, type Sequelize } from "sequelize";
import { SequelizeStorage, Umzug } from "umzug";
import { DATABASE_ENVIRONMENT_SETTING } from "#src/common/automaticWrites.js";
import logger from "#src/common/logger.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { baseline } from "./0001-baseline.js";
import { accountLockoutKeys } from "./0002-account-lockout-keys.js";
import { userMfa } from "./0003-user-mfa.js";
import { mfaTrustedDevices } from "./0004-mfa-trusted-devices.js";
import { adminActivityLogs } from "./0005-admin-activity-logs.js";
import { adminAccessLogs } from "./0006-admin-access-logs.js";
import { bugAssignees } from "./0007-bug-assignees.js";
import { bugSeverityComponent } from "./0008-bug-severity-component.js";
import { healthLogIndexes } from "./0009-health-log-indexes.js";
import { securityAlertKeys } from "./0010-security-alert-keys.js";
import { bugScheduleKeys } from "./0011-bug-schedule-keys.js";
import { laboratoryAccessPermission } from "./0012-laboratory-access-permission.js";
import { bugIssueUniqueIndex } from "./0013-bug-issue-unique-index.js";
import { permissionNameFormat } from "./0014-permission-name-format.js";
import { versionedFunctions } from "./0015-versioned-functions.js";
import { absoluteInstants } from "./0016-absolute-instants.js";
import { googleIdentity } from "./0017-google-identity.js";
import { usageMetrics } from "./0018-usage-metrics.js";
import { scheduledConfigurationChanges } from "./0019-scheduled-configuration-changes.js";
import { retiredUserPreferences } from "./0020-user-preferences.js";
import { userDisplayPreferences } from "./0021-user-display-preferences.js";
import { healthCheckIntervalKey } from "./0022-health-check-interval-key.js";
import { healthCheckIntervalCategory } from "./0023-health-check-interval-category.js";
import { serviceAlertKeys } from "./0024-service-alert-keys.js";
import { visitHistory } from "./0025-visit-history.js";
import { usageOverview } from "./0026-usage-overview.js";
import { accountCreationDay } from "./0027-account-creation-day.js";
import { signInsByHour } from "./0028-sign-ins-by-hour.js";
import { configurationCreatePermission } from "./0029-configuration-create-permission.js";
import { visitsByHour } from "./0030-visits-by-hour.js";
import { visitDayIndex } from "./0031-visit-day-index.js";
import { anonymousVisitsMigration } from "./0032-anonymous-visits.js";
import { knownDevices } from "./0033-known-devices.js";
import { bugOriginalReport } from "./0034-bug-original-report.js";
import { protectedRoles } from "./0035-protected-roles.js";
import { bugNoteKind } from "./0036-bug-note-kind.js";
import { guestSecret } from "./0037-guest-secret.js";
import { yearlyVisitsCountryCode } from "./0038-yearly-visits-country-code.js";
import { foreignKeyIndexes } from "./0039-foreign-key-indexes.js";
import { activityLogsPermission } from "./0040-activity-logs-permission.js";
import { userEmailLowerUnique } from "./0041-user-email-lower-unique.js";
import { userSessionCutoff } from "./0042-user-session-cutoff.js";
import { serviceActionsByAccount } from "./0043-service-actions-by-account.js";
import { routePermissions } from "./0044-route-permissions.js";
import { signUpRolesFromKey } from "./0045-sign-up-roles-from-key.js";
import { roleAndPermissionUniqueNames } from "./0046-role-permission-unique-names.js";
import { countryCode3Required } from "./0047-country-code3-required.js";
import { activityWarningOutcome } from "./0048-activity-warning-outcome.js";
import { fixSignupTriggerAndIndexes } from "./0049-fix-signup-trigger-and-indexes.js";
import type { SchemaMigration } from "./MigrationContext.js";

// Applied in order at start-up, each one once; append new migrations here
export const ADMIN_MIGRATIONS: SchemaMigration[] = [
  baseline,
  accountLockoutKeys,
  userMfa,
  mfaTrustedDevices,
  adminActivityLogs,
  adminAccessLogs,
  bugAssignees,
  bugSeverityComponent,
  healthLogIndexes,
  securityAlertKeys,
  bugScheduleKeys,
  laboratoryAccessPermission,
  bugIssueUniqueIndex,
  permissionNameFormat,
  versionedFunctions,
  absoluteInstants,
  googleIdentity,
  usageMetrics,
  scheduledConfigurationChanges,
  retiredUserPreferences,
  userDisplayPreferences,
  healthCheckIntervalKey,
  healthCheckIntervalCategory,
  serviceAlertKeys,
  visitHistory,
  usageOverview,
  accountCreationDay,
  signInsByHour,
  configurationCreatePermission,
  visitsByHour,
  visitDayIndex,
  anonymousVisitsMigration,
  knownDevices,
  bugOriginalReport,
  protectedRoles,
  bugNoteKind,
  guestSecret,
  yearlyVisitsCountryCode,
  foreignKeyIndexes,
  activityLogsPermission,
  userEmailLowerUnique,
  userSessionCutoff,
  serviceActionsByAccount,
  routePermissions,
  signUpRolesFromKey,
  roleAndPermissionUniqueNames,
  countryCode3Required,
  activityWarningOutcome,
  fixSignupTriggerAndIndexes,
];

// The schema is shared with other services: a name of our own
export const ADMIN_MIGRATIONS_TABLE = "admin_migrations";

export function createMigrator(
  sequelize: Sequelize,
  schema: string,
  migrations: SchemaMigration[] = ADMIN_MIGRATIONS,
): Umzug<{ sequelize: Sequelize; schema: string }> {
  if (!schema.trim()) {
    // An empty DB_SCHEMA would put the tables in "public"
    throw new Error("DB_SCHEMA is empty: refusing to run the migrations.");
  }
  return new Umzug({
    migrations,
    context: { sequelize, schema },
    storage: new SequelizeStorage({
      sequelize,
      schema,
      tableName: ADMIN_MIGRATIONS_TABLE,
      modelName: "AdminMigration",
    }),
    logger: {
      info: (event) => logger.info(`[MIGRATION] ${JSON.stringify(event)}`),
      warn: (event) => logger.warn(`[MIGRATION] ${JSON.stringify(event)}`),
      error: (event) => logger.err(`[MIGRATION] ${JSON.stringify(event)}`),
      debug: () => {
        // Debug events are not logged
      },
    },
  });
}

// The database may still be starting when the service starts (deploy, reboot)
export async function waitForDatabase(
  sequelize: Sequelize,
  attempts = 10,
  delayMs = 3000,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sequelize.authenticate();
      return;
    } catch (e) {
      if (attempt >= attempts) {
        throw e;
      }
      logger.warn(
        `[MIGRATION] Database unreachable (${attempt}/${attempts}): ${errorMessage(e)}`,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }
}

// The environment the database says it is (variamos.environment), or null
export async function readDatabaseEnvironment(
  sequelize: Sequelize,
): Promise<string | null> {
  const rows = await sequelize.query<{ value: string | null }>(
    "SELECT current_setting(:name, true) AS value",
    {
      replacements: { name: DATABASE_ENVIRONMENT_SETTING },
      type: QueryTypes.SELECT,
    },
  );
  return rows[0]?.value || null;
}

// The lock of the admin migrations on one schema: a number of its own, that
// another service of the shared schema does not take, and the schema
// (EV-148, INF-11)
const MIGRATION_LOCK_KEY = 148_039;
const LOCK_POLL_MS = 1000;

// Dedicated PostgreSQL client interface obtained from the Sequelize pool for
// session-level advisory locks outside any open transaction.
interface PgAdvisoryLockClient {
  query<Row extends Record<string, unknown>>(
    sql: string,
    values: readonly unknown[],
  ): Promise<{ rows: Row[] }>;
}

interface PoolConnectionManager {
  getConnection(options: { type: "write" }): Promise<unknown>;
  releaseConnection(connection: unknown): Promise<void>;
}

const isPoolConnectionManager = (
  value: unknown,
): value is PoolConnectionManager =>
  typeof value === "object" &&
  value !== null &&
  "getConnection" in value &&
  typeof value.getConnection === "function" &&
  "releaseConnection" in value &&
  typeof value.releaseConnection === "function";

const isPgAdvisoryLockClient = (
  value: unknown,
): value is PgAdvisoryLockClient =>
  typeof value === "object" &&
  value !== null &&
  "query" in value &&
  typeof value.query === "function";

/**
 * Runs `run` while holding a session-level PostgreSQL advisory lock on
 * `schema`. A second instance that starts at the same time polls every
 * `pollMs` until the first finishes, then finds nothing left to apply.
 *
 * Holding the lock on a dedicated pool connection outside any transaction
 * avoids keeping an `idle in transaction` session open (which would be killed
 * by `idle_in_transaction_session_timeout` or interfere with
 * `CREATE INDEX CONCURRENTLY`), while still releasing the lock automatically
 * if the process dies or in `finally` on normal/error completion.
 */
export async function withMigrationLock<T>(
  sequelize: Sequelize,
  schema: string,
  run: () => Promise<T>,
  pollMs = LOCK_POLL_MS,
): Promise<T> {
  const manager: unknown = sequelize.connectionManager;
  if (!isPoolConnectionManager(manager)) {
    throw new Error("Sequelize connectionManager is unavailable for locking.");
  }
  const connection = await manager.getConnection({ type: "write" });
  if (!isPgAdvisoryLockClient(connection)) {
    await manager.releaseConnection(connection);
    throw new Error(
      "Database pool connection does not support direct queries.",
    );
  }
  let acquired = false;
  try {
    for (let waiting = false; ; waiting = true) {
      const { rows } = await connection.query<{ taken: boolean }>(
        "SELECT pg_try_advisory_lock($1, hashtext($2)) AS taken",
        [MIGRATION_LOCK_KEY, schema],
      );
      if (rows[0]?.taken) {
        acquired = true;
        break;
      }
      if (!waiting) {
        logger.info(
          "[MIGRATION] Another instance is migrating: waiting for it to end",
        );
      }
      await new Promise((resolve) => {
        setTimeout(resolve, pollMs);
      });
    }
    return await run();
  } finally {
    if (acquired) {
      try {
        await connection.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          MIGRATION_LOCK_KEY,
          schema,
        ]);
      } catch (error) {
        logger.warn(
          `[MIGRATION] Could not release advisory lock: ${errorMessage(error)}`,
        );
      }
    }
    await manager.releaseConnection(connection);
  }
}

// Returns the names of the migrations applied by this run
export async function runMigrations(
  sequelize: Sequelize,
  schema: string,
  migrations?: SchemaMigration[],
): Promise<string[]> {
  const applied = await withMigrationLock(sequelize, schema, () =>
    createMigrator(sequelize, schema, migrations).up(),
  );
  return applied.map((migration) => migration.name);
}

/**
 * Applies the migrations at start, on the connection of the migration
 * account, closed before the server listens; on the one of the service when
 * there is none (EV-69). Returns the line for the log.
 */
export async function migrateAtStart(
  service: Sequelize,
  migration: Sequelize | null,
  schema: string,
): Promise<string> {
  if (!migration) {
    const applied = await runMigrations(service, schema);
    return `${applied.length} migration(s) applied`;
  }
  try {
    const applied = await runMigrations(migration, schema);
    return `${applied.length} migration(s) applied by the migration account`;
  } finally {
    await migration.close();
  }
}
