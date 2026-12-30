import { QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import { PROTECTED_ROLE_KEYS } from "#src/Domain/AccessControl/ProtectedRoles.js";
import { PLAIN_SCHEMA } from "./0015-versioned-functions.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";
import { hasUserColumns } from "./userColumns.js";

const MIGRATION = "0049-fix-signup-trigger-and-indexes";
const KEY = PROTECTED_ROLE_KEYS.signUp;

// Non-partial lookup index matching byAddress() queries: lower(email) with
// living-first ordering (is_deleted ASC, created_at ASC).
export const USER_EMAIL_LOOKUP_INDEX = "user_email_lower_lookup_idx";
export const ROLE_PERMISSION_PERMISSION_INDEX =
  "role_permission_permission_id_idx";
export const USER_ROLE_ROLE_INDEX = "user_role_role_id_idx";
export const HEALTH_LOG_CHECKED_AT_BRIN_INDEX =
  "microservice_health_logs_checked_at_brin_idx";

interface AdminIndexSpec {
  readonly name: string;
  readonly table: string;
  readonly definition: string;
  readonly requiredUserColumns?: readonly string[];
}

// Only tables owned by the administration database owner are indexed here;
// shared tables owned by another database role (such as project_history or
// project_annotation) cannot be altered by the admin migration account.
export const ADMIN_PERFORMANCE_INDEXES: readonly AdminIndexSpec[] = [
  {
    name: USER_EMAIL_LOOKUP_INDEX,
    table: "user",
    definition: `(lower("email"), "is_deleted", "created_at")`,
    requiredUserColumns: ["email", "is_deleted", "created_at"],
  },
  {
    name: ROLE_PERMISSION_PERMISSION_INDEX,
    table: "role_permission",
    definition: `("permission_id")`,
  },
  {
    name: USER_ROLE_ROLE_INDEX,
    table: "user_role",
    definition: `("role_id")`,
  },
  {
    name: HEALTH_LOG_CHECKED_AT_BRIN_INDEX,
    table: "microservice_health_logs",
    definition: `USING brin ("checked_at")`,
  },
];

/**
 * Hardens the sign-up trigger against two failure modes that could block all
 * account registrations:
 * 1. Guarding the numeric/integer casts inside nested CASE expressions ensures
 *    the planner cannot cast a non-numeric or out-of-range JSON element before
 *    checking jsonb_typeof().
 * 2. Joining against the role table filters out deleted or nonexistent role
 *    IDs before INSERT, because ON CONFLICT DO NOTHING does not suppress
 *    foreign-key violations.
 */
const hardenedSignUpFunction = (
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
  SELECT DISTINCT NEW."id", r."id"
    FROM jsonb_array_elements(role_ids) AS e(value)
   CROSS JOIN LATERAL (
     SELECT CASE
              WHEN jsonb_typeof(e.value) = 'number' THEN
                CASE
                  WHEN e.value::text::numeric BETWEEN 1 AND 2147483647
                   AND e.value::text::numeric = trunc(e.value::text::numeric)
                  THEN e.value::text::numeric::integer
                END
            END AS role_id
   ) AS parsed
   INNER JOIN ${s}."role" r ON r."id" = parsed.role_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$function$`;

const signUpTrigger = (s: string) =>
  `CREATE OR REPLACE TRIGGER after_insert_user AFTER INSERT ON ${s}."user" FOR EACH ROW EXECUTE FUNCTION ${s}.insert_user_role()`;

async function tableExists(
  { sequelize, schema }: MigrationContext,
  table: string,
): Promise<boolean> {
  const [row] = await sequelize.query<{ exists: boolean }>(
    "SELECT to_regclass(:table) IS NOT NULL AS exists",
    {
      replacements: { table: `"${schema}"."${table}"` },
      type: QueryTypes.SELECT,
    },
  );
  return row?.exists ?? false;
}

// true when valid, false when an interrupted CONCURRENTLY build left it
// invalid, null when absent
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

async function ensureConcurrentIndex(
  context: MigrationContext,
  index: AdminIndexSpec,
): Promise<boolean> {
  const { sequelize, schema } = context;
  if (index.requiredUserColumns) {
    if (!(await hasUserColumns(context, index.requiredUserColumns))) {
      return false;
    }
  } else if (!(await tableExists(context, index.table))) {
    return false;
  }

  const state = await indexState(context, index.name);
  if (state === true) return false;
  if (state === false) {
    await sequelize.query(
      `DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${index.name}"`,
    );
  }
  await sequelize.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index.name}"
       ON "${schema}"."${index.table}" ${index.definition}`,
  );
  return true;
}

export const fixSignupTriggerAndIndexes: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    if (!PLAIN_SCHEMA.test(schema)) {
      throw new Error(
        `${MIGRATION}: the schema name "${schema}" is not a plain name.`,
      );
    }

    const triggerUpdated = await sequelize.transaction(async (transaction) => {
      const [tables] = await sequelize.query<{ ready: boolean }>(
        `SELECT to_regclass(:userRole) IS NOT NULL
            AND to_regclass(:role) IS NOT NULL
            AND to_regclass(:userTable) IS NOT NULL AS ready`,
        {
          replacements: {
            userRole: `"${schema}"."user_role"`,
            role: `"${schema}"."role"`,
            userTable: `"${schema}"."user"`,
          },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      if (!tables?.ready) return false;
      await sequelize.query(hardenedSignUpFunction(schema), { transaction });
      await sequelize.query(signUpTrigger(schema), { transaction });
      return true;
    });

    // Indexes are created CONCURRENTLY outside any transaction so writes keep
    // flowing while each index is built.
    let built = 0;
    for (const index of ADMIN_PERFORMANCE_INDEXES) {
      if (await ensureConcurrentIndex(context, index)) {
        built += 1;
      }
    }

    logger.info(
      `[MIGRATION] ${MIGRATION}: sign-up trigger ${triggerUpdated ? "hardened" : "skipped"}, ${built} index(es) built`,
    );
  },
  down: refuseRollback("sign-up trigger hardening and lookup indexes"),
};
