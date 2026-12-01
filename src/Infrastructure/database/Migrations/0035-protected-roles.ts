import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import { PROTECTED_ROLE_KEYS } from "#src/Domain/AccessControl/ProtectedRoles.js";
import { SIGN_UP_DEFAULT_ROLE_IDS } from "./0015-versioned-functions.js";
import { addConfigurationKeys } from "./configurationKeys.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0035-protected-roles";

// The guest role was found by its name at each visit: the role named
// "guest" now, whatever its case, the oldest if there are several. The
// role table belongs to the shared schema, not to the baseline.
async function guestRoleId({
  sequelize,
  schema,
}: MigrationContext): Promise<number> {
  const [table] = await sequelize.query<{ exists: boolean }>(
    "SELECT to_regclass(:table) IS NOT NULL AS exists",
    {
      replacements: { table: `"${schema}"."role"` },
      type: QueryTypes.SELECT,
    },
  );
  if (!table?.exists) return 0;
  const [row] = await sequelize.query<{ id: number | null }>(
    `SELECT min("id") AS "id" FROM "${schema}"."role"
      WHERE lower("name") = 'guest'`,
    { type: QueryTypes.SELECT },
  );
  return row?.id ?? 0;
}

/**
 * Names the roles given to guests and to new accounts (EV-144 lot 2,
 * AUTH-05, AUTH-21). Read-only keys: the hierarchy protects these roles,
 * and naming another role here would give it to every visitor.
 */
export const protectedRoles: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const guest = await guestRoleId(context);
    if (guest === 0) {
      logger.warn(
        `[MIGRATION] ${MIGRATION}: no role named guest, visitors get no role`,
      );
    }
    await addConfigurationKeys(context, MIGRATION, [
      {
        key: PROTECTED_ROLE_KEYS.guest,
        value: guest,
        type: "number",
        category: "security",
        readOnly: true,
        description:
          "Role of visitors who are not signed in (0: none). It cannot be renamed or deleted, and only accounts that can create permissions add a permission to it.",
      },
      {
        key: PROTECTED_ROLE_KEYS.signUp,
        value: [...SIGN_UP_DEFAULT_ROLE_IDS],
        type: "array",
        category: "security",
        readOnly: true,
        description:
          "Roles every new account receives. They cannot be renamed or deleted, and only accounts that can create permissions add a permission to them.",
      },
    ]);
  },
  // The keys only name existing roles: removing them would leave these
  // roles without protection, so they stay
  down: refuseRollback("protected roles"),
};
