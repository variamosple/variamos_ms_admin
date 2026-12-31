import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { scopeOf } from "../transactionOf.js";
import { SessionCutoffRepositoryImpl } from "./SessionCutoffRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "ev163_cutoffs";
const ADA = "ada-0001";
const BOB = "bob-0002";
const AT = 1_796_893_200;

describe.skipIf(!url)("Session cutoffs on PostgreSQL (EV-163)", () => {
  let sequelize: Sequelize;
  let cutoffs: SessionCutoffRepositoryImpl;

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
    cutoffs = new SessionCutoffRepositoryImpl(sequelize, SCHEMA);
  });

  // Each test starts from the two accounts, never cut, with a fresh cache
  beforeEach(async () => {
    await sequelize.query(`DELETE FROM "${SCHEMA}"."user"`);
    await sequelize.query(
      `INSERT INTO "${SCHEMA}"."user" ("id") VALUES (:ada), (:bob)`,
      { replacements: { ada: ADA, bob: BOB } },
    );
    cutoffs = new SessionCutoffRepositoryImpl(sequelize, SCHEMA);
  });

  afterAll(async () => {
    await sequelize?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sequelize?.close();
  });

  it("has no cutoff for an account never cut", async () => {
    expect(await cutoffs.cutoffOf(BOB)).toBeNull();
  });

  it("keeps the cutoff to the second", async () => {
    await cutoffs.cutAll(ADA, AT);

    expect(await cutoffs.cutoffOf(ADA)).toBe(AT);
  });

  it("moves a cutoff forward, never back", async () => {
    await cutoffs.cutAll(ADA, AT + 60);
    await cutoffs.cutAll(ADA, AT);

    expect(await cutoffs.cutoffOf(ADA)).toBe(AT + 60);
  });

  it("leaves an unknown account alone, without failing", async () => {
    await expect(cutoffs.cutAll("nobody", AT)).resolves.toBeUndefined();

    expect(await cutoffs.cutoffOf("nobody")).toBeNull();
  });

  it("writes in the transaction it is given", async () => {
    const transaction = await sequelize.transaction();
    await cutoffs.cutAll(BOB, AT, scopeOf(transaction));
    await transaction.rollback();

    expect(await cutoffs.cutoffOf(BOB)).toBeNull();
  });

  it("goes with the account when it is deleted", async () => {
    await cutoffs.cutAll(BOB, AT);
    await sequelize.query(`DELETE FROM "${SCHEMA}"."user" WHERE "id" = :bob`, {
      replacements: { bob: BOB },
    });

    const rows = await sequelize.query(
      `SELECT 1 FROM "${SCHEMA}"."user_session_cutoff" WHERE "user_id" = :bob`,
      { replacements: { bob: BOB }, type: QueryTypes.SELECT },
    );
    expect(rows).toHaveLength(0);
  });

  it("caches reads briefly and invalidates immediately when cutAll runs", async () => {
    expect(await cutoffs.cutoffOf(ADA)).toBeNull();
    await cutoffs.cutAll(ADA, AT);
    expect(await cutoffs.cutoffOf(ADA)).toBe(AT);
  });
});
