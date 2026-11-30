import { Sequelize } from "sequelize";
import { AccessHierarchyRepositoryImpl } from "./AccessHierarchyRepository.js";

// Needs a disposable PostgreSQL, as the migration tests do:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_access_hierarchy";

const TOP = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";
const CLOSED = "5d7f9b1c-3e5a-4c7d-8f0b-2a4c6e8d0f13";

describe.skipIf(!url)(
  "AccessHierarchyRepositoryImpl on PostgreSQL (EV-144 lot 1)",
  () => {
    let sequelize: Sequelize;
    let repository: AccessHierarchyRepositoryImpl;

    beforeAll(async () => {
      sequelize = new Sequelize(url as string, { logging: false });
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
      // The columns the repository reads, typed as in production
      await sequelize.query(`
        CREATE TABLE "${SCHEMA}"."user" (
          "id" uuid PRIMARY KEY, "is_enabled" boolean, "is_deleted" boolean);
        CREATE TABLE "${SCHEMA}"."role" ("id" integer PRIMARY KEY);
        CREATE TABLE "${SCHEMA}"."permission" (
          "id" integer PRIMARY KEY, "name" text);
        CREATE TABLE "${SCHEMA}"."user_role" (
          "user_id" text, "role_id" integer);
        CREATE TABLE "${SCHEMA}"."role_permission" (
          "role_id" integer, "permission_id" integer);
        INSERT INTO "${SCHEMA}"."user" VALUES
          ('${TOP}', true, false), ('${CLOSED}', false, false);
        INSERT INTO "${SCHEMA}"."role" VALUES (1);
        INSERT INTO "${SCHEMA}"."permission" VALUES (1, 'permissions::create');
        INSERT INTO "${SCHEMA}"."role_permission" VALUES (1, 1);
        INSERT INTO "${SCHEMA}"."user_role" VALUES ('${TOP}', 1);
      `);
      repository = new AccessHierarchyRepositoryImpl(sequelize, SCHEMA);
    });

    afterAll(async () => {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize?.close();
    });

    it("reads the permissions of an account", async () => {
      expect(await repository.getAccountPermissions(TOP)).toEqual({
        isActive: true,
        permissions: ["permissions::create"],
      });
    });

    // AUTH-02: compared as text, the capitals found no account, so the
    // guard let the operation through; the other repositories found it
    it("finds an account named in capitals, as the operations do", async () => {
      expect(await repository.getAccountPermissions(TOP.toUpperCase())).toEqual(
        { isActive: true, permissions: ["permissions::create"] },
      );
    });

    it("reads a closed account as inactive", async () => {
      expect(await repository.getAccountPermissions(CLOSED)).toEqual({
        isActive: false,
        permissions: [],
      });
    });

    it("finds no account for an unknown id", async () => {
      expect(
        await repository.getAccountPermissions(
          "00000000-0000-4000-8000-000000000000",
        ),
      ).toBeNull();
    });

    it("lists the active holders of a permission", async () => {
      expect(await repository.listActiveHolders("permissions::create")).toEqual(
        [{ userId: TOP, roleId: 1 }],
      );
    });
  },
);
