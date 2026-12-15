import { readFileSync } from "node:fs";
import { QueryTypes, Sequelize } from "sequelize";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { RolePermission } from "#src/Domain/Role/Entity/RolePermission.js";
import { RolePermissionFilter } from "#src/Domain/Role/Entity/RolePermissionFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { RolePermissionRepositoryImpl } from "./RolePermissionRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_role_permission_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

// The permissions of the tests, by id
const PERMISSIONS: Record<number, string> = {
  1: "projects::query",
  2: "projects::update",
  7: "admin::users::query",
  17: "admin::roles::query",
  70: "admin::bugs::query",
};

/** The permissions of a role on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("RolePermissionRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let rolePermissions: RolePermissionRepositoryImpl;
  let teacher: number;
  let admin: number;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  const addRole = async (name: string) => {
    const [row] = await select<{ id: number }>(
      `INSERT INTO "${SCHEMA}".role (name) VALUES ('${name}') RETURNING id`,
    );
    return row?.id ?? 0;
  };

  const grant = (roleId: number, ...permissionIds: number[]) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
       SELECT :roleId, unnest(ARRAY[:permissionIds]::int[])`,
      { replacements: { roleId, permissionIds } },
    );

  const granted = (roleId: number) =>
    select<{ permission_id: number }>(
      `SELECT permission_id FROM "${SCHEMA}".role_permission
        WHERE role_id = ${roleId} ORDER BY permission_id`,
    ).then((rows) => rows.map(({ permission_id }) => permission_id));

  const listed = async (
    roleId: number,
    search?: string,
    pageNumber?: number,
    pageSize?: number,
  ) => {
    const response = await rolePermissions.queryRolePermissions(
      new RequestModel(
        "tx",
        new RolePermissionFilter(roleId, pageNumber, pageSize, search),
      ),
    );
    return {
      ids: response.data?.map(({ id }) => id),
      total: response.totalCount,
    };
  };

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(productionSchema());
    await runMigrations(setup, SCHEMA);

    // The models are bound to the connection read from the environment when
    // they load: point it at the test schema, then load them again
    const target = new URL(url as string);
    vi.stubEnv("DB_HOST", target.hostname);
    vi.stubEnv("DB_PORT", target.port || "5432");
    vi.stubEnv("DB_USER", decodeURIComponent(target.username));
    vi.stubEnv("DB_PASSWORD", decodeURIComponent(target.password));
    vi.stubEnv("DB_DATABASE", target.pathname.slice(1));
    vi.stubEnv("DB_SCHEMA", SCHEMA);
    vi.stubEnv("DB_SSL", "false");
    vi.resetModules();
    orm = (await import("#src/Infrastructure/VariamosORM.js")).default;
    const { RolePermissionRepositoryImpl } = await import(
      "./RolePermissionRepository.js"
    );
    rolePermissions = new RolePermissionRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}".role, "${SCHEMA}".user_role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission CASCADE`,
    );
    await setup.query(
      `INSERT INTO "${SCHEMA}".permission (id, name)
       SELECT key::int, value FROM json_each_text(:permissions)`,
      { replacements: { permissions: JSON.stringify(PERMISSIONS) } },
    );
    teacher = await addRole("Teacher");
    admin = await addRole("Admin");
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the permissions of a role", () => {
    beforeEach(async () => {
      await grant(admin, 1, 2, 7, 17, 70);
      await grant(teacher, 1);
    });

    it("are the permissions of that role only, by name, and the total counts them", async () => {
      expect(await listed(teacher)).toEqual({ ids: [1], total: 1 });
      // admin::bugs, admin::roles, admin::users, projects::query, ::update
      expect(await listed(admin)).toEqual({
        ids: [70, 17, 7, 1, 2],
        total: 5,
      });
    });

    it("find a part of the name, case ignored, or the exact id, in the list and in the total", async () => {
      expect(await listed(admin, "ADMIN::")).toEqual({
        ids: [70, 17, 7],
        total: 3,
      });
      // 7 is an id: neither 17 nor 70
      expect(await listed(admin, "7")).toEqual({ ids: [7], total: 1 });
      // "_" is read as it is, not as any character
      expect(await listed(admin, "_")).toEqual({ ids: [], total: 0 });
      expect(await listed(teacher, "admin")).toEqual({ ids: [], total: 0 });
    });

    it("page without losing or repeating a permission", async () => {
      const pages = [
        await listed(admin, undefined, 1, 2),
        await listed(admin, undefined, 2, 2),
        await listed(admin, undefined, 3, 2),
      ];

      expect(pages.map(({ ids }) => ids)).toEqual([[70, 17], [7, 1], [2]]);
      expect(pages.map(({ total }) => total)).toEqual([5, 5, 5]);
    });
  });

  describe("a grant", () => {
    it("gives the permission once, even asked twice", async () => {
      const asked = new RequestModel("tx", new RolePermission(teacher, 2));

      expect(
        (await rolePermissions.createRolePermission(asked)).errorCode,
      ).toBeUndefined();
      expect(
        (await rolePermissions.createRolePermission(asked)).errorCode,
      ).toBeUndefined();
      expect(await granted(teacher)).toEqual([2]);
    });

    it("succeeds for each of simultaneous requests, with one row", async () => {
      const asked = () =>
        rolePermissions.createRolePermission(
          new RequestModel("tx", new RolePermission(teacher, 2)),
        );

      const answers = await Promise.all([asked(), asked(), asked()]);

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(await granted(teacher)).toEqual([2]);
    });

    it("is not found, never a system error, for a role or a permission that does not exist", async () => {
      const noRole = await rolePermissions.createRolePermission(
        new RequestModel("tx", new RolePermission(admin + 100, 2)),
      );
      const noPermission = await rolePermissions.createRolePermission(
        new RequestModel("tx", new RolePermission(teacher, 999)),
      );

      expect(noRole.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(noPermission.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await granted(teacher)).toEqual([]);
    });
  });

  describe("a withdrawal", () => {
    it("takes this permission from this role, and nothing else", async () => {
      await grant(teacher, 1, 2);
      await grant(admin, 1);

      const response = await rolePermissions.deleteRolePermission(
        new RequestModel("tx", new RolePermission(teacher, 1)),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await granted(teacher)).toEqual([2]);
      expect(await granted(admin)).toEqual([1]);
      // The permission itself stays
      expect(
        await select(`SELECT id FROM "${SCHEMA}".permission WHERE id = 1`),
      ).toEqual([{ id: 1 }]);
    });
  });
});
