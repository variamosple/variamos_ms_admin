import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";
import {
  createMissingPermissions,
  hasPermissionTables,
} from "./permissionGrants.js";

const MIGRATION = "0044-route-permissions";

/**
 * The permissions the routes and the menu of the admin ask for that no
 * earlier migration creates (EV-162 lot 2): they came only from the data set
 * of the tests (VariaMosAdmin/tests/db/config.sql) and from production,
 * where an administrator made them. laboratory::access (0012),
 * configurations::create (0029) and activity-logs::query (0040) have their
 * own migration. languages::create, product-line::create and the three
 * admin::*::query are those of other services that the menu shows.
 */
export const ROUTE_PERMISSIONS = [
  "users::query",
  "users::update",
  "users::delete",
  "users::reset-mfa",
  "roles::query",
  "roles::create",
  "roles::update",
  "roles::delete",
  "roles::assign",
  "permissions::query",
  "permissions::create",
  "permissions::update",
  "permissions::delete",
  "my-account::query",
  "my-account::update",
  "configurations::query",
  "configurations::update",
  "micro-services::query",
  "micro-services::update",
  "metrics::query",
  "bugs::query",
  "bugs::update",
  "bugs::sync",
  "admin::notifications::dispatch",
  "admin::languages::query",
  "admin::projects::query",
  "admin::models::query",
  "languages::create",
  "product-line::create",
] as const;

/**
 * Creates by name those that are missing, and only them: a database built
 * from the migrations then has every permission its code asks for, and
 * production, which has them all, gets no row. No role is given any (choice
 * C1 of EV-162): production keeps its assignments, the kit and the tests
 * take theirs from config.sql. In one transaction.
 */
export const routePermissions: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const created = await context.sequelize.transaction(async (transaction) =>
      (await hasPermissionTables(context, transaction))
        ? await createMissingPermissions(
            context,
            transaction,
            ROUTE_PERMISSIONS,
          )
        : null,
    );
    if (created === null) {
      logger.info(
        `[MIGRATION] ${MIGRATION}: no permission tables in this schema, nothing to create`,
      );
      return;
    }
    const names = created.length > 0 ? `: ${created.join(", ")}` : "";
    logger.info(
      `[MIGRATION] ${MIGRATION}: ${created.length} of ${ROUTE_PERMISSIONS.length} permission(s) created${names}`,
    );
  },
  // Reverting would remove permissions that roles may have been given since
  down: refuseRollback("route permissions"),
};
