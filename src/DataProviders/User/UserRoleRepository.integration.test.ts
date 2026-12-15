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
import { UserRole } from "#src/Domain/User/Entity/UserRole.js";
import { UserRoleFilter } from "#src/Domain/User/Entity/UserRoleFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { UserRoleRepositoryImpl } from "./UserRoleRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_user_role_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/** The roles of an account on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("UserRoleRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let userRoles: UserRoleRepositoryImpl;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  // The ids of the roles created, in the order of their names
  const addRoles = async (...names: string[]) => {
    const ids: number[] = [];
    for (const name of names) {
      const [row] = await setup.query<{ id: number }>(
        `INSERT INTO "${SCHEMA}".role (name) VALUES (:name) RETURNING id`,
        { replacements: { name }, type: QueryTypes.SELECT },
      );
      ids.push(row?.id ?? 0);
    }
    return ids;
  };

  const addAccounts = (...ids: string[]) =>
    setup.query(
      `INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
       SELECT id, id, id, id || '@uni.edu' FROM unnest(ARRAY[:ids]) AS id`,
      { replacements: { ids } },
    );

  const assign = (userId: string, ...roleIds: number[]) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
       SELECT :userId, unnest(ARRAY[:roleIds]::int[])`,
      { replacements: { userId, roleIds } },
    );

  const held = (userId: string) =>
    select<{ role_id: number }>(
      `SELECT role_id FROM "${SCHEMA}".user_role
        WHERE user_id = '${userId}' ORDER BY role_id`,
    ).then((rows) => rows.map(({ role_id }) => role_id));

  const page = (userId: string, pageNumber?: number, pageSize?: number) =>
    userRoles.queryUserRoles(
      new RequestModel("tx", new UserRoleFilter(userId, pageNumber, pageSize)),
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
    const { UserRoleRepositoryImpl } = await import("./UserRoleRepository.js");
    userRoles = new UserRoleRepositoryImpl();
  });

  beforeEach(async () => {
    // No role for a new account: each test gives the roles it reads
    await setup.query(
      `DELETE FROM "${SCHEMA}".configurations
        WHERE key = 'security.roles.sign_up_role_ids';
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".role, "${SCHEMA}".user_role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission CASCADE`,
    );
    await addAccounts("u-ana", "u-bruno");
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the roles of an account", () => {
    let ids: number[];

    beforeEach(async () => {
      ids = await addRoles(
        "Teacher",
        "Admin",
        "Student",
        "Editor",
        "Assistant",
      );
      await assign("u-ana", ...ids);
      await assign("u-bruno", ids[0] ?? 0);
    });

    it("are the roles of that account only, and the total counts them", async () => {
      const response = await page("u-bruno");

      expect(response.data?.map(({ name }) => name)).toEqual(["Teacher"]);
      expect(response.totalCount).toBe(1);
      expect((await page("u-nobody")).data).toEqual([]);
      expect((await page("u-nobody")).totalCount).toBe(0);
    });

    it("come by name, so that the pages lose and repeat none", async () => {
      const pages = [
        await page("u-ana", 1, 2),
        await page("u-ana", 2, 2),
        await page("u-ana", 3, 2),
      ];

      const [teacher, admin, student, editor, assistant] = ids;
      expect(pages.map(({ data }) => data?.map(({ id }) => id))).toEqual([
        [admin, assistant],
        [editor, student],
        [teacher],
      ]);
      expect(pages.map(({ totalCount }) => totalCount)).toEqual([5, 5, 5]);
    });

    it("show a name stored outside the rule of roles, flagged, without failing", async () => {
      const [odd = 0] = await addRoles("Student_x");
      await assign("u-bruno", odd);

      const response = await page("u-bruno");

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toEqual([
        { id: odd, name: "Student_x", nameValid: false },
        { id: ids[0], name: "Teacher", nameValid: true },
      ]);
    });
  });

  describe("the roles of an account with their permissions", () => {
    it("give each role of the account its own permissions, and no role of another account", async () => {
      const [teacher = 0, student = 0, admin = 0] = await addRoles(
        "Teacher",
        "Student",
        "Admin",
      );
      await setup.query(
        `INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (1, 'projects::query'), (2, 'projects::update'),
                  (3, 'admin::users::query');
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           VALUES (${teacher}, 1), (${teacher}, 2), (${admin}, 3);`,
      );
      await assign("u-ana", teacher, student);
      await assign("u-bruno", admin);

      const response = await userRoles.queryUserRolesDetails(
        new RequestModel("tx", new UserRoleFilter("u-ana")),
      );

      expect(response.errorCode).toBeUndefined();
      const byName = Object.fromEntries(
        (response.data ?? []).map(({ name, permissions }) => [
          name,
          permissions?.map(({ name: permission }) => permission).sort(),
        ]),
      );
      expect(byName).toEqual({
        Teacher: ["projects::query", "projects::update"],
        Student: [],
      });
    });

    it("show a name stored outside the rule of roles, flagged, by name, without failing", async () => {
      const [teacher = 0, odd = 0] = await addRoles("Teacher", "Student_x");
      await setup.query(
        `INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (1, 'projects::query'), (2, 'projects::update');
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           VALUES (${odd}, 2), (${teacher}, 1);`,
      );
      await assign("u-ana", teacher, odd);

      const response = await userRoles.queryUserRolesDetails(
        new RequestModel("tx", new UserRoleFilter("u-ana")),
      );

      expect(response.errorCode).toBeUndefined();
      expect(
        response.data?.map(({ id, name, nameValid, permissions }) => ({
          id,
          name,
          nameValid,
          permissions: permissions.map(({ name: permission }) => permission),
        })),
      ).toEqual([
        {
          id: odd,
          name: "Student_x",
          nameValid: false,
          permissions: ["projects::update"],
        },
        {
          id: teacher,
          name: "Teacher",
          nameValid: true,
          permissions: ["projects::query"],
        },
      ]);
    });
  });

  describe("an assignment", () => {
    it("gives the role once, even asked twice", async () => {
      const [teacher = 0] = await addRoles("Teacher");
      const asked = new RequestModel("tx", new UserRole("u-ana", teacher));

      expect((await userRoles.createUserRole(asked)).errorCode).toBeUndefined();
      expect((await userRoles.createUserRole(asked)).errorCode).toBeUndefined();
      expect(await held("u-ana")).toEqual([teacher]);
    });

    it("succeeds for both of two simultaneous requests, with one row", async () => {
      const [teacher = 0] = await addRoles("Teacher");
      const asked = () =>
        userRoles.createUserRole(
          new RequestModel("tx", new UserRole("u-ana", teacher)),
        );

      const answers = await Promise.all([asked(), asked(), asked()]);

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(await held("u-ana")).toEqual([teacher]);
    });

    it("is not found, never a system error, for a role or an account that does not exist", async () => {
      const [teacher = 0] = await addRoles("Teacher");

      const noRole = await userRoles.createUserRole(
        new RequestModel("tx", new UserRole("u-ana", teacher + 100)),
      );
      const noAccount = await userRoles.createUserRole(
        new RequestModel("tx", new UserRole("u-nobody", teacher)),
      );

      expect(noRole.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(noAccount.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await held("u-ana")).toEqual([]);
    });
  });

  describe("a removal", () => {
    it("takes this role from this account, and nothing else", async () => {
      const [teacher = 0, admin = 0] = await addRoles("Teacher", "Admin");
      await assign("u-ana", teacher, admin);
      await assign("u-bruno", teacher);

      const response = await userRoles.deleteUserRole(
        new RequestModel("tx", new UserRole("u-ana", teacher)),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await held("u-ana")).toEqual([admin]);
      expect(await held("u-bruno")).toEqual([teacher]);
      // The role itself stays
      expect(
        await select(`SELECT id FROM "${SCHEMA}".role ORDER BY id`),
      ).toEqual([{ id: teacher }, { id: admin }]);
    });
  });
});
