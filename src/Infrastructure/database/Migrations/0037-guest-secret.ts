import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0037-guest-secret";

export const GUEST_SECRET_TABLE = "guest_secret";

// The secret the admin hands to each guest with its identifier (EV-146,
// SEC-14): a guest comes back only with both, so the identifier alone, seen
// on a shared project, no longer opens the guest's work. Only the SHA-256
// of the secret is stored. A guest has no row in "user": no foreign key.
const statements = (s: string) => [
  `CREATE TABLE IF NOT EXISTS "${s}"."${GUEST_SECRET_TABLE}" (
    "guest_id" text NOT NULL,
    "secret_hash" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "last_used_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "guest_secret_pkey" PRIMARY KEY ("guest_id"),
    CONSTRAINT "guest_secret_hash_check"
      CHECK ("secret_hash" ~ '^[0-9a-f]{64}$')
  )`,
  `CREATE INDEX IF NOT EXISTS "guest_secret_last_used_idx"
     ON "${s}"."${GUEST_SECRET_TABLE}" ("last_used_at")`,
];

export const guestSecret: SchemaMigration = {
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
  // Reverting would forget the secrets: any identifier could then be taken
  down: refuseRollback("guest secrets"),
};
