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

// Returns the names of the migrations applied by this run
export async function runMigrations(
  sequelize: Sequelize,
  schema: string,
  migrations?: SchemaMigration[],
): Promise<string[]> {
  const applied = await createMigrator(sequelize, schema, migrations).up();
  return applied.map((migration) => migration.name);
}
