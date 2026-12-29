import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTECTED_ROLE_KEYS } from "#src/Domain/AccessControl/ProtectedRoles.js";
import {
  ADMIN_PERFORMANCE_INDEXES,
  fixSignupTriggerAndIndexes,
  HEALTH_LOG_CHECKED_AT_BRIN_INDEX,
  ROLE_PERMISSION_PERMISSION_INDEX,
  USER_EMAIL_LOOKUP_INDEX,
  USER_ROLE_ROLE_INDEX,
} from "./0049-fix-signup-trigger-and-indexes.js";
import { runMigrations } from "./Migrator.js";

// Needs a disposable PostgreSQL:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;

const S = "t49_trigger_indexes";
const KEY = PROTECTED_ROLE_KEYS.signUp;

describe.skipIf(!url)(
  "0049-fix-signup-trigger-and-indexes on PostgreSQL",
  () => {
    let sequelize: Sequelize;
    let accounts = 0;

    const context = () => ({ sequelize, schema: S });

    const setKey = (value: string) =>
      sequelize.query(
        `UPDATE "${S}"."configurations" SET "value" = CAST(:value AS jsonb)
          WHERE "key" = :key`,
        { replacements: { key: KEY, value } },
      );

    const signUp = async (email?: string) => {
      accounts += 1;
      const id = `account-${accounts}`;
      const addr = email ?? `user-${accounts}@example.test`;
      await sequelize.query(
        `INSERT INTO "${S}"."user" ("id", "email") VALUES (:id, :email)`,
        { replacements: { id, email: addr } },
      );
      return (
        await sequelize.query<{ role_id: number }>(
          `SELECT "role_id" FROM "${S}"."user_role" WHERE "user_id" = :id
            ORDER BY "role_id"`,
          { replacements: { id }, type: QueryTypes.SELECT },
        )
      ).map((row) => row.role_id);
    };

    beforeAll(async () => {
      sequelize = new Sequelize(url as string, { logging: false });
      await sequelize.authenticate();
      await sequelize.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
      await sequelize.query(`CREATE SCHEMA "${S}"`);
      await sequelize.query(
        `CREATE TABLE "${S}"."user" (
           "id" text PRIMARY KEY,
           "email" text NOT NULL,
           "is_deleted" boolean NOT NULL DEFAULT false,
           "created_at" timestamptz NOT NULL DEFAULT now())`,
      );
      await sequelize.query(
        `CREATE TABLE "${S}"."role" ("id" serial PRIMARY KEY, "name" text NOT NULL)`,
      );
      await sequelize.query(
        `CREATE TABLE "${S}"."permission" ("id" serial PRIMARY KEY, "name" text NOT NULL)`,
      );
      await sequelize.query(
        `CREATE TABLE "${S}"."role_permission" ("role_id" int, "permission_id" int)`,
      );
      await sequelize.query(
        `CREATE TABLE "${S}"."user_role" (
           "user_id" text NOT NULL REFERENCES "${S}"."user" ("id"),
           "role_id" int NOT NULL REFERENCES "${S}"."role" ("id"),
           PRIMARY KEY ("user_id", "role_id"))`,
      );
      await sequelize.query(
        `INSERT INTO "${S}"."role" ("id", "name")
           SELECT n, 'Role ' || n FROM generate_series(1, 7) AS n`,
      );

      const connection = new Sequelize(url as string, { logging: false });
      try {
        await runMigrations(connection, S);
      } finally {
        await connection.close();
      }
    });

    afterAll(async () => {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
      await sequelize?.close();
    });

    it("does not fail sign-up when configured role IDs do not exist or are mistyped", async () => {
      await setKey(
        '[2, 999999, "not-a-number", true, {"nested": 1}, -5, 0, 1.5, 2147483648, 3, 2, null]',
      );

      expect(await signUp()).toEqual([2, 3]);

      // Even when every configured role ID is absent from the role table, the
      // user account is still created with zero roles instead of failing with 23503.
      await setKey("[888888, 999999]");
      expect(await signUp()).toEqual([]);

      await setKey("[2, 3]");
    });

    it("builds all four admin-owned performance indexes validly", async () => {
      const rows = await sequelize.query<{
        name: string;
        valid: boolean;
        access_method: string;
      }>(
        `SELECT c.relname AS name,
                i.indisvalid AS valid,
                am.amname AS access_method
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_am am ON am.oid = c.relam
          WHERE n.nspname = :schema
            AND c.relname IN (:names)
          ORDER BY c.relname`,
        {
          replacements: {
            schema: S,
            names: ADMIN_PERFORMANCE_INDEXES.map((index) => index.name),
          },
          type: QueryTypes.SELECT,
        },
      );

      expect(rows).toEqual([
        {
          name: HEALTH_LOG_CHECKED_AT_BRIN_INDEX,
          valid: true,
          access_method: "brin",
        },
        {
          name: ROLE_PERMISSION_PERMISSION_INDEX,
          valid: true,
          access_method: "btree",
        },
        {
          name: USER_EMAIL_LOOKUP_INDEX,
          valid: true,
          access_method: "btree",
        },
        {
          name: USER_ROLE_ROLE_INDEX,
          valid: true,
          access_method: "btree",
        },
      ]);
    });

    it("uses user_email_lower_lookup_idx for lower(email) lookup ordered by is_deleted, created_at", async () => {
      await sequelize.query(
        `INSERT INTO "${S}"."user" ("id", "email", "is_deleted")
         SELECT 'bulk-' || g, 'bulk-' || g || '@example.test', (g % 5 = 0)
           FROM generate_series(1, 500) AS g
         ON CONFLICT DO NOTHING`,
      );
      await sequelize.query(`ANALYZE "${S}"."user"`);

      const plan = await sequelize.transaction(async (transaction) => {
        await sequelize.query("SET LOCAL enable_seqscan = off", {
          transaction,
        });
        const rows = await sequelize.query<{ "QUERY PLAN": string }>(
          `EXPLAIN
           SELECT "id" FROM "${S}"."user"
            WHERE lower("email") = 'bulk-42@example.test'
            ORDER BY "is_deleted" ASC, "created_at" ASC
            LIMIT 1`,
          { type: QueryTypes.SELECT, transaction },
        );
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });

      expect(plan).toContain(USER_EMAIL_LOOKUP_INDEX);
    });

    it("is idempotent when re-run and refuses rollback", async () => {
      await expect(
        fixSignupTriggerAndIndexes.up({
          name: fixSignupTriggerAndIndexes.name,
          context: context(),
        }),
      ).resolves.toBeUndefined();

      await expect(
        fixSignupTriggerAndIndexes.down?.({
          name: fixSignupTriggerAndIndexes.name,
          context: context(),
        }),
      ).rejects.toThrow("cannot be reverted");
    });
  },
);
