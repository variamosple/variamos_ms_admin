import logger from "#src/common/logger.js";
import type { MigrationContext, SchemaMigration } from "./MigrationContext.js";

export const BUG_ORIGINAL_COLUMNS = [
  "original_title",
  "original_description",
] as const;

// The title and text the reporter wrote (EV-19). An administrator who
// approves a bug may reword title and description, which GitHub receives;
// the originals stay as reported. NULL reads "no original kept", and a write
// that forgets the columns still succeeds.
// A bug saved before is its own original only while it was never approved
// (pending or rejected, no issue): the text of a published bug may have been
// reworded, and the GitHub sync puts the issue footer in it (MET-06), so its
// original is unknown and stays NULL. The audit notes keep the old text of a
// rewording in the bug history.
const statements = (s: string) => [
  `ALTER TABLE "${s}"."bugs"
     ADD COLUMN IF NOT EXISTS "original_title" text,
     ADD COLUMN IF NOT EXISTS "original_description" text`,
  `UPDATE "${s}"."bugs"
      SET "original_title" = COALESCE("original_title", "title"),
          "original_description" = COALESCE("original_description", "description")
    WHERE ("original_title" IS NULL OR "original_description" IS NULL)
      AND "status"::text IN ('pending', 'rejected')
      AND "git_issue_number" IS NULL`,
];

export const bugOriginalReport: SchemaMigration = {
  name: "0034-bug-original-report",
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    await sequelize.transaction(async (transaction) => {
      for (const statement of statements(schema)) {
        await sequelize.query(statement, { transaction });
      }
    });
    logger.info(
      "[MIGRATION] 0034-bug-original-report: each bug keeps the title and text first reported",
    );
  },
  // Loses the originals of the bugs reworded since: a backup of bugs is
  // taken before the deployment (H-bkp-ev19)
  down: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    await sequelize.query(
      `ALTER TABLE "${schema}"."bugs"
         DROP COLUMN IF EXISTS "original_title",
         DROP COLUMN IF EXISTS "original_description"`,
    );
  },
};
