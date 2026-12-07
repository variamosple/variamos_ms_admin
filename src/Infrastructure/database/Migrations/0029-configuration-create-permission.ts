import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";
import { grantPermissionAlongside } from "./permissionGrants.js";

// Creates a configuration from the screen (EV-18 lot C.3)
const CREATE_PERMISSION = "configurations::create";

// Whoever may change a configuration may create one (decision of 2026-11-15)
const UPDATE_PERMISSION = "configurations::update";

export const configurationCreatePermission: SchemaMigration = {
  name: "0029-configuration-create-permission",
  up: async ({ context }: { context: MigrationContext }) => {
    const granted = await context.sequelize.transaction((transaction) =>
      grantPermissionAlongside(context, transaction, {
        permission: CREATE_PERMISSION,
        alongside: UPDATE_PERMISSION,
      }),
    );
    logger.info(
      granted === null
        ? `[MIGRATION] 0029-configuration-create-permission: no permission tables in this schema, ${CREATE_PERMISSION} to create in the Permissions page`
        : `[MIGRATION] 0029-configuration-create-permission: ${CREATE_PERMISSION} ready, granted to ${granted} role(s) holding ${UPDATE_PERMISSION}`,
    );
  },
  // Reverting would take the permission from roles an administrator gave it to
  down: refuseRollback("Configuration create permission"),
};
