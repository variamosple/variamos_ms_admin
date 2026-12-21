import { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminActivityLogs } from "./0005-admin-activity-logs.js";
import { activityWarningOutcome } from "./0048-activity-warning-outcome.js";
import type { SchemaMigration } from "./MigrationContext.js";

// Needs a disposable PostgreSQL, as Migrator.integration.test.ts. Each test
// builds a schema of its own: the tests run in a random order
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMAS = ["t48_before", "t48_after", "t48_guard"];
const CHECK = "admin_activity_logs_outcome_check";

describe.skipIf(!url)("0048-activity-warning-outcome on PostgreSQL", () => {
  let sequelize: Sequelize;

  const run = (migration: SchemaMigration, schema: string) =>
    migration.up({
      context: { sequelize, schema },
      name: migration.name,
    } as never);

  /** The journal as migration 0005 creates it, with these lines. */
  const journalWith = async (schema: string, outcomes: string[]) => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "${schema}"`);
    await run(adminActivityLogs, schema);
    for (const outcome of outcomes) await insert(schema, outcome);
  };

  const insert = (schema: string, outcome: string) =>
    sequelize.query(
      `INSERT INTO "${schema}"."admin_activity_logs"
         ("action", "entity_type", "outcome")
       VALUES ('security.alert', 'security-alert', :outcome)`,
      { replacements: { outcome } },
    );

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
  });

  afterAll(async () => {
    for (const schema of SCHEMAS) {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await sequelize?.close();
  });

  it("is needed: the journal of 0005 refuses a warning line", async () => {
    await journalWith("t48_before", []);

    await expect(insert("t48_before", "warning")).rejects.toThrow(CHECK);
  });

  it("keeps the lines, accepts warning and still refuses anything else", async () => {
    await journalWith("t48_after", ["success", "failed"]);

    await run(activityWarningOutcome, "t48_after");
    // Twice, as after a restart: nothing changes
    await run(activityWarningOutcome, "t48_after");

    await insert("t48_after", "warning");
    await expect(insert("t48_after", "maybe")).rejects.toThrow(CHECK);
    const [rows] = await sequelize.query(
      `SELECT "outcome" FROM "t48_after"."admin_activity_logs" ORDER BY "id"`,
    );
    expect(rows).toEqual([
      { outcome: "success" },
      { outcome: "failed" },
      { outcome: "warning" },
    ]);
  });

  it("leaves the journal append-only", async () => {
    await journalWith("t48_guard", ["success"]);

    await run(activityWarningOutcome, "t48_guard");

    await expect(
      sequelize.query(
        `UPDATE "t48_guard"."admin_activity_logs" SET "outcome" = 'warning'`,
      ),
    ).rejects.toThrow("append-only");
  });

  it("cannot be reverted", async () => {
    await expect(activityWarningOutcome.down?.({} as never)).rejects.toThrow(
      "cannot be reverted",
    );
  });
});
