import { Sequelize } from "sequelize";
import { AccessHierarchyRepositoryImpl } from "./AccessHierarchyRepository.js";

// Needs a disposable PostgreSQL, as the migration tests do:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;

const TOP = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";
const CLOSED = "5d7f9b1c-3e5a-4c7d-8f0b-2a4c6e8d0f13";

// user.id is text in production (reference schemas, copy of the kit); a
// cast of the given id to uuid failed there: every guarded route answered
// 500. The queries hold for a uuid column too.
describe.skipIf(!url).each(["text", "uuid"])(
  "AccessHierarchyRepositoryImpl on PostgreSQL, account id as %s",
  (idType) => {
    const SCHEMA = `t_access_hierarchy_${idType}`;
    let sequelize: Sequelize;
    let repository: AccessHierarchyRepositoryImpl;

    beforeAll(async () => {
      sequelize = new Sequelize(url as string, { logging: false });
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
      // The columns the repository reads
      await sequelize.query(`
        CREATE TABLE "${SCHEMA}"."user" (
          "id" ${idType} PRIMARY KEY, "is_enabled" boolean, "is_deleted" boolean);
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
        CREATE TABLE "${SCHEMA}"."configurations" (
          "key" varchar(100) PRIMARY KEY, "value" jsonb);
        INSERT INTO "${SCHEMA}"."configurations" VALUES
          ('security.roles.guest_role_id', '4'),
          ('security.roles.sign_up_role_ids', '[2, 3]'),
          ('security.lockout.max_attempts', '5');
        CREATE TABLE "${SCHEMA}"."scheduled_configuration_changes" (
          "id" serial PRIMARY KEY, "config_key" varchar(100));
        INSERT INTO "${SCHEMA}"."scheduled_configuration_changes"
          ("config_key") VALUES ('security.lockout.max_attempts');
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

    it("reads a closed account as inactive", async () => {
      expect(await repository.getAccountPermissions(CLOSED)).toEqual({
        isActive: false,
        permissions: [],
      });
    });

    it.each([
      "00000000-0000-4000-8000-000000000000",
      // An id that is not a uuid finds nothing, without an error
      "kit-admin",
      "",
    ])("finds no account for %j", async (userId) => {
      expect(await repository.getAccountPermissions(userId)).toBeNull();
    });

    // EV-144 lot 2: the keys of migration 0035, read as jsonb
    it("reads the roles given to guests and new accounts", async () => {
      expect(await repository.getProtectedRoles()).toEqual({
        guestRoleId: 4,
        signUpRoleIds: [2, 3],
      });
    });

    it("reads the key of a planned change, or none", async () => {
      expect(await repository.getScheduledChangeKey(1)).toBe(
        "security.lockout.max_attempts",
      );
      expect(await repository.getScheduledChangeKey(2)).toBeNull();
    });

    it("lists the active holders of a permission", async () => {
      expect(await repository.listActiveHolders("permissions::create")).toEqual(
        [{ userId: TOP, roleId: 1 }],
      );
    });
  },
);
