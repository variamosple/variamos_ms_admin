import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { QueryTypes, Sequelize } from "sequelize";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  ADMIN_MIGRATIONS,
  ADMIN_MIGRATIONS_TABLE,
  migrateAtStart,
} from "./Migrator.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const NAME = "t_migration_account";
const OWNER = `${NAME}_owner`;
const MIGRATOR = `${NAME}_migrator`;
const SERVICE = `${NAME}_service`;
const PASSWORD = randomBytes(16).toString("hex");

const productionSchema = () =>
  readFileSync(
    new URL("./fixtures/production-schema-2026-12-13.sql", import.meta.url),
    "utf8",
  ).replaceAll("variamos.", `"${NAME}".`);

/**
 * The accounts of production (EV-69): an owner that cannot sign in, the
 * migration account that acts as it, and the account of the service, which
 * has rights on the data only.
 */
describe.skipIf(!url)("The migration account on PostgreSQL", () => {
  let setup: Sequelize;
  let service: Sequelize;

  const connectAs = (user: string, password = PASSWORD) => {
    const target = new URL(url as string);
    target.username = user;
    target.password = password;
    return new Sequelize(target.href, { logging: false });
  };

  const dropAll = async () => {
    await setup.query(`DROP SCHEMA IF EXISTS "${NAME}" CASCADE`);
    for (const role of [SERVICE, MIGRATOR, OWNER]) {
      await setup.query(`DROP ROLE IF EXISTS ${role}`);
    }
  };

  const appliedNames = async () =>
    (
      await setup.query<{ name: string }>(
        `SELECT name FROM "${NAME}".${ADMIN_MIGRATIONS_TABLE} ORDER BY name`,
        { type: QueryTypes.SELECT },
      )
    ).map(({ name }) => name);

  beforeAll(() => {
    setup = new Sequelize(url as string, { logging: false });
  });

  // The schema of production, three migrations late, for each test: they
  // run in a random order
  beforeEach(async () => {
    await dropAll();
    await setup.query(`
      CREATE ROLE ${OWNER} NOLOGIN;
      CREATE ROLE ${MIGRATOR} LOGIN PASSWORD '${PASSWORD}';
      GRANT ${OWNER} TO ${MIGRATOR};
      ALTER ROLE ${MIGRATOR} SET role = '${OWNER}';
      CREATE ROLE ${SERVICE} LOGIN PASSWORD '${PASSWORD}';
      CREATE SCHEMA "${NAME}" AUTHORIZATION ${OWNER};
      GRANT USAGE ON SCHEMA "${NAME}" TO ${SERVICE};
      ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA "${NAME}"
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${SERVICE};
      ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA "${NAME}"
        GRANT USAGE ON SEQUENCES TO ${SERVICE}`);
    // The tables of production belong to the owner
    await setup.query(`SET ROLE ${OWNER}; ${productionSchema()}; RESET ROLE`);
    service = connectAs(SERVICE);
  });

  afterEach(async () => {
    await service?.close();
    await dropAll();
  });

  afterAll(async () => {
    await setup?.close();
  });

  it("migrates for the owner; the service writes data and changes no structure", async () => {
    // First, the way the service migrates today: this account no longer can
    await expect(migrateAtStart(service, null, NAME)).rejects.toThrow(
      /must be owner|permission denied/,
    );
    const pending = ADMIN_MIGRATIONS.length - (await appliedNames()).length;
    expect(pending).toBeGreaterThan(0);

    expect(await migrateAtStart(service, connectAs(MIGRATOR), NAME)).toBe(
      `${pending} migration(s) applied by the migration account`,
    );

    expect(await appliedNames()).toHaveLength(ADMIN_MIGRATIONS.length);
    expect(
      await setup.query(
        "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = :name",
        { replacements: { name: NAME }, type: QueryTypes.SELECT },
      ),
    ).toEqual([{ tableowner: OWNER }]);
    // Closed before the server listens
    expect(
      await setup.query("SELECT 1 FROM pg_stat_activity WHERE usename = :who", {
        replacements: { who: MIGRATOR },
        type: QueryTypes.SELECT,
      }),
    ).toEqual([]);

    await service.query(
      `UPDATE "${NAME}".configurations SET updated_by = 'service'`,
    );
    for (const statement of [
      `ALTER TABLE "${NAME}".configurations ADD COLUMN extra text`,
      `DROP TABLE "${NAME}".configurations`,
      `TRUNCATE "${NAME}".configurations`,
      `ALTER TABLE "${NAME}".admin_activity_logs DISABLE TRIGGER ALL`,
      `CREATE TABLE "${NAME}".extra (id int)`,
    ]) {
      await expect(service.query(statement)).rejects.toThrow(
        /must be owner|permission denied/,
      );
    }

    expect(await migrateAtStart(service, connectAs(MIGRATOR), NAME)).toBe(
      "0 migration(s) applied by the migration account",
    );
  });

  it("fails on a wrong password, leaving the connection of the service open", async () => {
    await expect(
      migrateAtStart(service, connectAs(MIGRATOR, "not-this-one"), NAME),
    ).rejects.toThrow("password authentication failed");

    await service.authenticate();
  });

  it("without a migration account, migrates on the one of the service", async () => {
    const owner = connectAs(MIGRATOR);
    try {
      expect(await migrateAtStart(owner, null, NAME)).toMatch(
        /^\d+ migration\(s\) applied$/,
      );
      await owner.authenticate();
    } finally {
      await owner.close();
    }
  });
});
