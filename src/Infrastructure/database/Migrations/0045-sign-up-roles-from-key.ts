import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import { PROTECTED_ROLE_KEYS } from "#src/Domain/AccessControl/ProtectedRoles.js";
import {
  PLAIN_SCHEMA,
  SIGN_UP_DEFAULT_ROLE_IDS,
} from "./0015-versioned-functions.js";
import { addConfigurationKeys } from "./configurationKeys.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0045-sign-up-roles-from-key";
const KEY = PROTECTED_ROLE_KEYS.signUp;

/**
 * The sign-up trigger reads the roles of a new account from the key
 * security.roles.sign_up_role_ids instead of the numbers 2 and 3 written in
 * it (ADR-0057): one source for the trigger and the protection of the
 * roles. Only positive integers count, each once, as protectedRolesOf reads
 * them. A missing key, or one that is not a list, gives no role and a
 * warning in the database log, but the account is still created: the other
 * services that insert into "user" must not fail.
 *
 * SECURITY DEFINER: the trigger runs for every service that inserts into
 * "user" (languages, reviews), and reads the configuration of the admin with
 * the rights of its owner, not theirs. A trigger function cannot be called
 * on its own, and its search_path is fixed: every name is qualified.
 */
const signUpFunction = (
  s: string,
) => `CREATE OR REPLACE FUNCTION ${s}.insert_user_role()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  role_ids jsonb;
BEGIN
  SELECT c."value" INTO role_ids FROM ${s}."configurations" c
   WHERE c."key" = '${KEY}';
  IF role_ids IS NULL OR jsonb_typeof(role_ids) <> 'array' THEN
    RAISE WARNING 'insert_user_role: ${KEY} is missing or not a list, the new account gets no role';
    RETURN NEW;
  END IF;
  INSERT INTO ${s}."user_role" ("user_id", "role_id")
  SELECT DISTINCT NEW."id", e.value::text::numeric::integer
    FROM jsonb_array_elements(role_ids) AS e(value)
   WHERE jsonb_typeof(e.value) = 'number'
     AND e.value::text::numeric BETWEEN 1 AND 2147483647
     AND e.value::text::numeric = trunc(e.value::text::numeric)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$function$`;

const signUpTrigger = (s: string) =>
  `CREATE OR REPLACE TRIGGER after_insert_user AFTER INSERT ON ${s}."user" FOR EACH ROW EXECUTE FUNCTION ${s}.insert_user_role()`;

export const signUpRolesFromKey: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    if (!PLAIN_SCHEMA.test(schema)) {
      throw new Error(
        `${MIGRATION}: the schema name "${schema}" is not a plain name.`,
      );
    }
    const roles = await sequelize.transaction(async (transaction) => {
      // Missing where 0035 found the key left out (the copy of the kit):
      // the same value and description as 0035, a key there is kept
      await addConfigurationKeys(
        context,
        MIGRATION,
        [
          {
            key: KEY,
            value: [...SIGN_UP_DEFAULT_ROLE_IDS],
            type: "array",
            category: "security",
            readOnly: true,
            description:
              "Roles every new account receives. They cannot be renamed or deleted, and only accounts that can create permissions add a permission to them.",
          },
        ],
        transaction,
      );
      // The trigger writes to the shared user_role table, as in 0015
      const [table] = await sequelize.query<{ exists: boolean }>(
        "SELECT to_regclass(:table) IS NOT NULL AS exists",
        {
          replacements: { table: `"${schema}"."user_role"` },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      if (!table?.exists) return null;
      await sequelize.query(signUpFunction(schema), { transaction });
      await sequelize.query(signUpTrigger(schema), { transaction });
      // What the trigger gives from now on, for the log of the deployment
      return sequelize.query<{ id: number; name: string | null }>(
        `SELECT r."id", ro."name"
           FROM "${schema}"."configurations" c,
                jsonb_array_elements(
                  CASE jsonb_typeof(c."value") WHEN 'array' THEN c."value"
                    ELSE '[]'::jsonb END) AS e(value)
           CROSS JOIN LATERAL (SELECT e.value::text::numeric AS "id") r
           LEFT JOIN "${schema}"."role" ro ON ro."id" = r."id"
          WHERE c."key" = :key AND jsonb_typeof(e.value) = 'number'
            AND r."id" BETWEEN 1 AND 2147483647 AND r."id" = trunc(r."id")
          GROUP BY r."id", ro."name"
          ORDER BY r."id"`,
        { replacements: { key: KEY }, type: QueryTypes.SELECT, transaction },
      );
    });
    if (roles === null) {
      logger.warn(
        `[MIGRATION] ${MIGRATION}: no user_role table, so no sign-up trigger`,
      );
    } else if (roles.length === 0) {
      logger.warn(
        `[MIGRATION] ${MIGRATION}: ${KEY} names no role, new accounts get none`,
      );
    } else {
      const named = roles
        .map(({ id, name }) => `${id} (${name ?? "unknown role"})`)
        .join(", ");
      logger.info(
        `[MIGRATION] ${MIGRATION}: the sign-up trigger reads ${KEY}: ${named}`,
      );
    }
  },
  // Reverting would write the role numbers back into the trigger
  down: refuseRollback("sign-up roles"),
};
