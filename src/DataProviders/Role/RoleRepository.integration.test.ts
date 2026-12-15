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
import { Role } from "#src/Domain/Role/Entity/Role.js";
import {
  RoleFilter,
  type RoleFilterFields,
} from "#src/Domain/Role/Entity/RoleFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { RoleRepositoryImpl } from "./RoleRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_role_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/** The roles on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("RoleRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let roles: RoleRepositoryImpl;
  // The role the configuration names as the guest one
  let guestRoleId: number | null;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  // The ids of the roles created, in the order of their names
  const addRoles = async (...names: string[]) => {
    const ids: number[] = [];
    for (const name of names) {
      const [row] = await select<{ id: number }>(
        `INSERT INTO "${SCHEMA}".role (name) VALUES ('${name}') RETURNING id`,
      );
      ids.push(row?.id ?? 0);
    }
    return ids;
  };

  const listed = async (fields: RoleFilterFields) => {
    const response = await roles.queryRoles(
      new RequestModel("tx", new RoleFilter(fields)),
    );
    return {
      names: response.data?.map(({ name }) => name),
      total: response.totalCount,
    };
  };

  const links = (table: "user_role" | "role_permission") =>
    select<{ role_id: number }>(
      `SELECT role_id FROM "${SCHEMA}".${table} ORDER BY role_id`,
    ).then((rows) => rows.map(({ role_id }) => role_id));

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
    const { RoleRepositoryImpl } = await import("./RoleRepository.js");
    roles = new RoleRepositoryImpl({
      getProtectedRoles: async () => ({ guestRoleId }) as never,
    });
  });

  beforeEach(async () => {
    guestRoleId = null;
    await setup.query(
      `DROP TRIGGER IF EXISTS refuse_delete ON "${SCHEMA}".role;
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".role, "${SCHEMA}".user_role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission CASCADE`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the list", () => {
    beforeEach(async () => {
      await addRoles("Admin", "Editor", "Student", "Student tutor", "Teacher");
    });

    it("finds a part of the name, case ignored, and counts what it lists", async () => {
      expect(await listed({ name: "STUD" })).toEqual({
        names: ["Student", "Student tutor"],
        total: 2,
      });
      expect(await listed({ name: "nobody" })).toEqual({ names: [], total: 0 });
    });

    it("counts every role for an empty name, as it lists them", async () => {
      expect(await listed({ name: "" })).toEqual({
        names: ["Admin", "Editor", "Student", "Student tutor", "Teacher"],
        total: 5,
      });
    });

    it("pages in the order asked without losing or repeating a role", async () => {
      const page = async (pageNumber: number) =>
        listed({ name: "", pageNumber, pageSize: 2, sortOrder: "desc" });

      expect(await page(1)).toEqual({
        names: ["Teacher", "Student tutor"],
        total: 5,
      });
      expect(await page(2)).toEqual({ names: ["Student", "Editor"], total: 5 });
      expect(await page(3)).toEqual({ names: ["Admin"], total: 5 });
    });
  });

  describe("a name stored outside the rule of roles", () => {
    it("is listed as stored and flagged, and the other roles still are", async () => {
      // Written by hand in the database: the API refuses such a name
      const [admin, odd, student] = await addRoles(
        "Admin",
        "Student_x",
        "Student",
      );

      const response = await roles.queryRoles(
        new RequestModel("tx", new RoleFilter({ name: "" })),
      );

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toEqual([
        { id: admin, name: "Admin", nameValid: true },
        { id: student, name: "Student", nameValid: true },
        { id: odd, name: "Student_x", nameValid: false },
      ]);
      expect(response.totalCount).toBe(3);
    });

    it("opens the role, which can then be renamed under the rule", async () => {
      const [odd = 0] = await addRoles("Student_x");

      expect(
        (await roles.queryById(new RequestModel("tx", String(odd)))).data,
      ).toEqual({ id: odd, name: "Student_x", nameValid: false });

      await roles.updateRole(new RequestModel("tx", new Role(odd, "Student")));
      expect(
        (await roles.queryById(new RequestModel("tx", String(odd)))).data,
      ).toEqual({ id: odd, name: "Student", nameValid: true });
    });
  });

  describe("a deletion", () => {
    let kept: number;
    let removed: number;

    beforeEach(async () => {
      [kept = 0, removed = 0] = await addRoles("Kept", "Removed");
      await setup.query(
        `INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
           VALUES ('u-1', 'u-1', 'One', 'one@uni.edu'),
                  ('u-2', 'u-2', 'Two', 'two@uni.edu');
         INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (1, 'admin::users::read'), (2, 'admin::roles::read');
         INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
           VALUES ('u-1', ${kept}), ('u-1', ${removed}), ('u-2', ${removed});
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           VALUES (${kept}, 1), (${removed}, 1), (${removed}, 2);`,
      );
    });

    it("takes the role from its accounts and its permissions, and nothing of another role", async () => {
      const response = await roles.deleteRole(
        new RequestModel("tx", String(removed)),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await links("user_role")).toEqual([kept]);
      expect(await links("role_permission")).toEqual([kept]);
      expect(
        (await roles.queryById(new RequestModel("tx", String(removed)))).data,
      ).toBeNull();
      // The permissions themselves stay
      expect(
        await select(`SELECT id FROM "${SCHEMA}".permission ORDER BY id`),
      ).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it("leaves everything as it was when the role cannot be deleted", async () => {
      await setup.query(
        `CREATE OR REPLACE FUNCTION "${SCHEMA}".refuse() RETURNS trigger
           LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE TRIGGER refuse_delete BEFORE DELETE ON "${SCHEMA}".role
           FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse();`,
      );

      const response = await roles.deleteRole(
        new RequestModel("tx", String(removed)),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(await links("user_role")).toEqual([kept, removed, removed]);
      expect(await links("role_permission")).toEqual([kept, removed, removed]);
    });

    it("is not found for a role that does not exist, and changes nothing", async () => {
      const response = await roles.deleteRole(
        new RequestModel("tx", String(removed + 100)),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await links("user_role")).toHaveLength(3);
    });
  });

  describe("one name per role (0046)", () => {
    it("creates one role only for simultaneous creations of one name", async () => {
      const create = () =>
        roles.createRole(new RequestModel("tx", new Role(null, "Tutor")));

      const answers = await Promise.all([create(), create(), create()]);

      expect(
        answers
          .map(({ errorCode }) => errorCode ?? "created")
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(["created", "DUPLICATE_ENTITY", "DUPLICATE_ENTITY"]);
      expect(await listed({ name: "tutor" })).toEqual({
        names: ["Tutor"],
        total: 1,
      });
    });

    it("refuses a name held by another role, at creation and at renaming", async () => {
      const [admin = 0, editor = 0] = await addRoles("Admin", "Editor");

      const created = await roles.createRole(
        new RequestModel("tx", new Role(null, "Admin")),
      );
      const renamed = await roles.updateRole(
        new RequestModel("tx", new Role(editor, "Admin")),
      );
      const kept = await roles.updateRole(
        new RequestModel("tx", new Role(admin, "Admin")),
      );

      expect(created.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
      expect(created.message).toBe("A role of this name already exists.");
      expect(renamed.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
      expect(kept.errorCode).toBeUndefined();
      expect(await listed({ name: "" })).toEqual({
        names: ["Admin", "Editor"],
        total: 2,
      });
    });
  });

  describe("a change of name", () => {
    it("renames the role named and no other", async () => {
      const [admin = 0, editor = 0] = await addRoles("Admin", "Editor");

      const response = await roles.updateRole(
        new RequestModel("tx", new Role(editor, "Reviewer")),
      );

      expect(response.errorCode).toBeUndefined();
      expect(
        (await roles.queryById(new RequestModel("tx", String(editor)))).data
          ?.name,
      ).toBe("Reviewer");
      expect(
        (await roles.queryById(new RequestModel("tx", String(admin)))).data
          ?.name,
      ).toBe("Admin");
    });

    it("is not found, never a success, for a role that does not exist", async () => {
      const [admin = 0] = await addRoles("Admin");

      const response = await roles.updateRole(
        new RequestModel("tx", new Role(admin + 100, "Ghost")),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(response.data).toBeUndefined();
    });
  });

  describe("the guest role", () => {
    it("is the role the configuration names by its id, with its permissions", async () => {
      // A role renamed Guest is not the guest role (AUTH-05)
      const [, visitor = 0] = await addRoles("Guest", "Visitor");
      await setup.query(
        `INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (3, 'languages::query'), (4, 'admin::users::read');
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           VALUES (${visitor}, 3);`,
      );
      guestRoleId = visitor;

      const response = await roles.queryGuestRole(new RequestModel("tx"));

      expect(response.data?.name).toBe("Visitor");
      expect(response.data?.permissions?.map(({ name }) => name)).toEqual([
        "languages::query",
      ]);
    });

    it("is none when the configuration names no role, or one that is gone", async () => {
      await addRoles("Guest");

      expect(
        (await roles.queryGuestRole(new RequestModel("tx"))).data,
      ).toBeUndefined();

      guestRoleId = 999_999;
      expect((await roles.queryGuestRole(new RequestModel("tx"))).data).toBe(
        null,
      );
    });
  });

  it("gives a new role the id the database chose", async () => {
    const created = (
      await roles.createRole(new RequestModel("tx", new Role(null, "Tutor")))
    ).data;

    expect(created?.id).toEqual(expect.any(Number));
    expect(
      (await roles.queryById(new RequestModel("tx", String(created?.id)))).data,
    ).toEqual({ id: created?.id, name: "Tutor", nameValid: true });
  });
});
