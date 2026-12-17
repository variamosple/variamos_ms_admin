import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { GuestSecretRepositoryImpl } from "./GuestSecretRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "ev146_guests";
const TABLE = `"${SCHEMA}"."guest_secret"`;
const GUEST = "6f1c2e8a-3b4d-4c5e-9f60-718293a4b5c6";
const HASH = "a".repeat(64);

describe.skipIf(!url)("Guest secrets on PostgreSQL (EV-146, SEC-14)", () => {
  let sequelize: Sequelize;
  let secrets: GuestSecretRepositoryImpl;

  const lastUsed = async () => {
    const [row] = await sequelize.query<{ last_used_at: Date }>(
      `SELECT "last_used_at" FROM ${TABLE} WHERE "guest_id" = :id`,
      { replacements: { id: GUEST }, type: QueryTypes.SELECT },
    );
    return row?.last_used_at;
  };

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
    await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
    await sequelize.query(
      `CREATE TABLE "${SCHEMA}"."user" ("id" text PRIMARY KEY, "email" text,
         "is_enabled" boolean, "is_deleted" boolean)`,
    );
    const connection = new Sequelize(url as string, { logging: false });
    try {
      await runMigrations(connection, SCHEMA);
    } finally {
      await connection.close();
    }
    secrets = new GuestSecretRepositoryImpl(sequelize, SCHEMA);
  });

  // Each test starts without any secret (EV-94)
  beforeEach(async () => {
    await sequelize.query(`TRUNCATE ${TABLE}`);
  });

  afterAll(async () => {
    await sequelize?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sequelize?.close();
  });

  it("has no secret for an unknown guest", async () => {
    expect(await secrets.secretHashOf(GUEST)).toBeNull();
  });

  it("keeps the first secret of a guest only", async () => {
    expect(await secrets.keep(GUEST.toUpperCase(), HASH)).toBe(true);
    expect(await secrets.keep(GUEST, "b".repeat(64))).toBe(false);

    // Stored in lowercase, read whatever the case
    expect(await secrets.secretHashOf(GUEST)).toBe(HASH);
    expect(await secrets.secretHashOf(GUEST.toUpperCase())).toBe(HASH);
  });

  it("records when the guest comes back", async () => {
    await secrets.keep(GUEST, HASH);
    await sequelize.query(
      `UPDATE ${TABLE} SET "last_used_at" = now() - interval '1 day'`,
    );
    const before = await lastUsed();

    await secrets.markUsed(GUEST);

    expect((await lastUsed())?.getTime()).toBeGreaterThan(
      before?.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  it("refuses a value that is not a SHA-256 in hexadecimal", async () => {
    await expect(
      secrets.keep("7a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d", "short"),
    ).rejects.toThrow();
  });

  it("refuses an uppercase or padded hash", async () => {
    for (const hash of ["A".repeat(64), `${"a".repeat(63)} `]) {
      await expect(
        secrets.keep("8b3c4d5e-6f7a-4b2c-9d0e-1f2a3b4c5d6e", hash),
      ).rejects.toThrow();
    }
  });
});
