import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import {
  EXPIRY_RULES,
  ExpiredRowsRepositoryImpl,
} from "./ExpiredRowsRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "ev148_expired_rows";

describe.skipIf(!url)(
  "Purge of the tables without bound (EV-148, INF-18)",
  () => {
    let sequelize: Sequelize;

    const purge = async (journal: string) => {
      const rule = EXPIRY_RULES.find((r) => r.journal === journal);
      if (!rule) throw new Error(`No rule ${journal}`);
      return new ExpiredRowsRepositoryImpl(
        sequelize,
        SCHEMA,
        rule,
      ).purgeExpired();
    };

    const left = (table: string, column: string) =>
      sequelize
        .query<{ value: string }>(
          `SELECT "${column}"::text AS "value" FROM "${SCHEMA}"."${table}"
          ORDER BY 1`,
          { type: QueryTypes.SELECT },
        )
        .then((rows) => rows.map(({ value }) => value));

    beforeAll(async () => {
      sequelize = new Sequelize(url as string, { logging: false });
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
      await sequelize.query(
        `CREATE TABLE "${SCHEMA}"."user" ("id" text PRIMARY KEY, "email" text,
         "is_enabled" boolean, "is_deleted" boolean);
       INSERT INTO "${SCHEMA}"."user" VALUES ('u1', 'a@example.com', true, false)`,
      );
      const connection = new Sequelize(url as string, { logging: false });
      try {
        await runMigrations(connection, SCHEMA);
      } finally {
        await connection.close();
      }
    });

    afterAll(async () => {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize?.close();
    });

    it("deletes the reset links ended or used more than a month ago", async () => {
      await sequelize.query(
        `INSERT INTO "${SCHEMA}"."password_reset_tokens"
         ("user_id", "token_hash", "expires_at", "used_at") VALUES
         ('u1', repeat('a', 64), now() - interval '40 days', NULL),
         ('u1', repeat('b', 64), now() - interval '40 days', now() - interval '10 days'),
         ('u1', repeat('c', 64), now() + interval '1 hour', NULL)`,
      );

      expect(await purge("password-reset-tokens")).toBe(1);
      expect(await left("password_reset_tokens", "token_hash")).toEqual([
        "b".repeat(64),
        "c".repeat(64),
      ]);
    });

    it("deletes the trusted browsers past their end", async () => {
      await sequelize.query(
        `INSERT INTO "${SCHEMA}"."user_mfa_trusted_device"
         ("user_id", "token_hash", "expires_at") VALUES
         ('u1', repeat('d', 64), now() - interval '1 minute'),
         ('u1', repeat('e', 64), now() + interval '1 day')`,
      );

      expect(await purge("trusted-devices")).toBe(1);
      expect(await left("user_mfa_trusted_device", "token_hash")).toEqual([
        "e".repeat(64),
      ]);
    });

    it("keeps a year of service actions and two years of daily statistics", async () => {
      await sequelize.query(
        `INSERT INTO "${SCHEMA}"."microservice_audit_logs"
         ("service_name", "action_type", "details", "performed_by", "created_at")
       VALUES ('old', 'STOP', '{}', 'u1', now() - interval '13 months'),
              ('new', 'STOP', '{}', 'u1', now() - interval '11 months');
       INSERT INTO "${SCHEMA}"."microservice_daily_stats"
         ("service_name", "stat_date", "uptime_percentage", "avg_latency_ms",
          "total_checks", "successful_checks", "degraded_checks", "failed_checks")
       VALUES ('old', current_date - interval '25 months', 100, 1, 1, 1, 0, 0),
              ('new', current_date - interval '23 months', 100, 1, 1, 1, 0, 0)`,
      );

      expect(await purge("service-audit")).toBe(1);
      expect(await purge("service-daily-stats")).toBe(1);
      expect(await left("microservice_audit_logs", "service_name")).toEqual([
        "new",
      ]);
      expect(await left("microservice_daily_stats", "service_name")).toEqual([
        "new",
      ]);
    });

    it("deletes guest secrets unused for more than 90 days", async () => {
      await sequelize.query(
        `INSERT INTO "${SCHEMA}"."guest_secret"
         ("guest_id", "secret_hash", "created_at", "last_used_at") VALUES
         ('guest-old', repeat('a', 64), now() - interval '120 days', now() - interval '91 days'),
         ('guest-active', repeat('b', 64), now() - interval '120 days', now() - interval '10 days')`,
      );

      expect(await purge("guest-secrets")).toBe(1);
      expect(await left("guest_secret", "guest_id")).toEqual(["guest-active"]);
    });
  },
);
