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
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import {
  PermissionFilter,
  type PermissionFilterFields,
} from "#src/Domain/Permission/Entity/PermissionFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { PermissionRepositoryImpl } from "./PermissionRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_permission_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/** The permissions on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("PermissionRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let permissions: PermissionRepositoryImpl;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  const listed = async (fields: PermissionFilterFields) => {
    const response = await permissions.queryPermissions(
      new RequestModel("tx", new PermissionFilter(fields)),
    );
    return {
      ids: response.data?.map(({ id }) => id),
      total: response.totalCount,
    };
  };

  const nameOf = async (id: number) =>
    (await permissions.queryById(new RequestModel("tx", id))).data?.name;

  const grants = () =>
    select<{ role_id: number; permission_id: number }>(
      `SELECT role_id, permission_id FROM "${SCHEMA}".role_permission
        ORDER BY role_id, permission_id`,
    );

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
    const { PermissionRepositoryImpl } = await import(
      "./PermissionRepository.js"
    );
    permissions = new PermissionRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `DROP TRIGGER IF EXISTS refuse_delete ON "${SCHEMA}".permission;
       TRUNCATE "${SCHEMA}".permission, "${SCHEMA}".role,
                "${SCHEMA}".role_permission CASCADE;
       INSERT INTO "${SCHEMA}".role (id, name) OVERRIDING SYSTEM VALUE
         VALUES (1, 'Admin'), (2, 'Editor');
       INSERT INTO "${SCHEMA}".permission (id, name)
         VALUES (7, 'admin::users::query'), (17, 'admin::roles::query'),
                (70, 'languages::query'), (100, 'admin::roles::update');
       INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
         VALUES (1, 7), (1, 17), (2, 7);`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the list", () => {
    it("finds a part of the name, case ignored, and counts what it lists", async () => {
      expect(await listed({ name: "ROLES" })).toEqual({
        ids: [17, 100],
        total: 2,
      });
      expect(await listed({ name: "::query" })).toEqual({
        ids: [17, 7, 70],
        total: 3,
      });
    });

    it("finds the exact id besides the names that hold the number", async () => {
      // No name holds 7: the permission of id 7 only, not 17 nor 70
      expect(await listed({ name: "7" })).toEqual({ ids: [7], total: 1 });
      // Read as the number 7, in the list and in the total
      expect(await listed({ name: "07" })).toEqual({ ids: [7], total: 1 });
    });

    it("counts every permission for an empty name, as it lists them", async () => {
      expect(await listed({ name: "" })).toEqual({
        ids: [17, 100, 7, 70],
        total: 4,
      });
    });

    it("pages in the order asked, the total unchanged", async () => {
      const page = (pageNumber: number) =>
        listed({ sortBy: "id", sortOrder: "desc", pageNumber, pageSize: 3 });

      expect(await page(1)).toEqual({ ids: [100, 70, 17], total: 4 });
      expect(await page(2)).toEqual({ ids: [7], total: 4 });
    });
  });

  describe("a name", () => {
    it("is refused when another permission holds it", async () => {
      const created = await permissions.createPermission(
        new RequestModel("tx", new Permission(null, "languages::query")),
      );
      const renamed = await permissions.updatePermission(
        new RequestModel("tx", new Permission(7, "languages::query")),
      );

      expect(created.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
      expect(renamed.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
      expect(await nameOf(7)).toBe("admin::users::query");
      expect(await listed({ name: "languages" })).toEqual({
        ids: [70],
        total: 1,
      });
    });

    it("is given to one permission only by simultaneous creations (0046)", async () => {
      const create = () =>
        permissions.createPermission(
          new RequestModel("tx", new Permission(null, "admin::bugs::update")),
        );

      const answers = await Promise.all([create(), create(), create()]);

      expect(
        answers
          .map(({ errorCode }) => errorCode ?? "created")
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(["created", "DUPLICATE_ENTITY", "DUPLICATE_ENTITY"]);
      expect(await listed({ name: "bugs::update" })).toMatchObject({
        total: 1,
      });
    });

    it("may be kept by its own permission", async () => {
      const response = await permissions.updatePermission(
        new RequestModel("tx", new Permission(7, "admin::users::query")),
      );

      expect(response.errorCode).toBeUndefined();
    });

    it("is given to a new permission, with the id the database chose", async () => {
      const response = await permissions.createPermission(
        new RequestModel("tx", new Permission(null, "admin::bugs::query")),
      );

      expect(response.data?.id).toEqual(expect.any(Number));
      expect(await nameOf(response.data?.id ?? 0)).toBe("admin::bugs::query");
    });

    it("changes on the permission named and no other", async () => {
      const response = await permissions.updatePermission(
        new RequestModel("tx", new Permission(17, "admin::roles::read")),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await nameOf(17)).toBe("admin::roles::read");
      expect(await nameOf(100)).toBe("admin::roles::update");
    });

    it("is not changed on a permission that does not exist", async () => {
      const response = await permissions.updatePermission(
        new RequestModel("tx", new Permission(999, "admin::ghost::read")),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });
  });

  describe("a deletion", () => {
    it("takes the permission from its roles, and nothing of another one", async () => {
      const response = await permissions.deletePermission(
        new RequestModel("tx", 7),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await grants()).toEqual([{ role_id: 1, permission_id: 17 }]);
      expect(await nameOf(7)).toBeUndefined();
      expect(await nameOf(17)).toBe("admin::roles::query");
    });

    it("leaves the roles their permission when it cannot be deleted", async () => {
      await setup.query(
        `CREATE OR REPLACE FUNCTION "${SCHEMA}".refuse() RETURNS trigger
           LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE TRIGGER refuse_delete BEFORE DELETE ON "${SCHEMA}".permission
           FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse();`,
      );

      const response = await permissions.deletePermission(
        new RequestModel("tx", 7),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(await grants()).toHaveLength(3);
    });

    it("is not found for a permission that does not exist", async () => {
      const response = await permissions.deletePermission(
        new RequestModel("tx", 999),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await grants()).toHaveLength(3);
    });
  });
});
