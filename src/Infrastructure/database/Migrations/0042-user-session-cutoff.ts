import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0042-user-session-cutoff";

export const USER_SESSION_CUTOFF_TABLE = "user_session_cutoff";

// For each account, the time before which every session is refused (EV-163,
// ADR-0139): a session signed in before it ends at its next request to the
// admin, and is not renewed. Written when the password changes, the account
// is closed, its second factor is turned off, or its owner signs out
// everywhere. Only the latest time is kept. Guests have no row in "user",
// so none here; an account deleted takes its row with it.
const statements = (s: string) => [
  `CREATE TABLE IF NOT EXISTS "${s}"."${USER_SESSION_CUTOFF_TABLE}" (
    "user_id" text NOT NULL,
    "cutoff_at" timestamp with time zone NOT NULL,
    CONSTRAINT "user_session_cutoff_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "user_session_cutoff_user_id_fkey" FOREIGN KEY ("user_id")
      REFERENCES "${s}"."user" ("id") ON DELETE CASCADE
  )`,
];

export const userSessionCutoff: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    await sequelize.transaction(async (transaction) => {
      for (const statement of statements(schema)) {
        await sequelize.query(statement, { transaction });
      }
    });
    logger.info(`[MIGRATION] ${MIGRATION}: table ready`);
  },
  // Reverting would give back the sessions of a changed password
  down: refuseRollback("session cutoffs"),
};
