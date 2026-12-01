import logger from "#src/common/logger.js";
import type { MigrationContext, SchemaMigration } from "./MigrationContext.js";

const MIGRATION = "0036-bug-note-kind";

// What a bug note is (EV-145, FEA-03): a comment an administrator wrote, or
// an audit trace the service wrote (approval, assignment). The screen told
// them apart by the "[Audit]" prefix of the text, which anyone could type.
// The notes written before keep that reading: one that starts with the
// prefix becomes an audit note, as the screen showed it until now.
const statements = (s: string) => [
  `ALTER TABLE "${s}"."bug_notes"
     ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'comment'`,
  `DO $$ BEGIN
     ALTER TABLE "${s}"."bug_notes"
       ADD CONSTRAINT "bug_notes_kind_check"
       CHECK ("kind" IN ('comment', 'audit'));
   EXCEPTION WHEN duplicate_object THEN NULL;
   END $$`,
  `UPDATE "${s}"."bug_notes"
      SET "kind" = 'audit'
    WHERE "kind" = 'comment' AND "body" LIKE '[Audit]%'`,
];

export const bugNoteKind: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    await sequelize.transaction(async (transaction) => {
      for (const statement of statements(schema)) {
        await sequelize.query(statement, { transaction });
      }
    });
    logger.info(
      `[MIGRATION] ${MIGRATION}: each bug note says whether it is a comment or an audit trace`,
    );
  },
  // The prefix stays in the text: the screen reads it again
  down: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    await sequelize.query(
      `ALTER TABLE "${schema}"."bug_notes" DROP COLUMN IF EXISTS "kind"`,
    );
  },
};
