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
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { NotificationRecipientDirectory } from "./NotificationRecipientDirectory.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_notification_recipient_directory";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/**
 * The accounts and roles a notification can reach, on PostgreSQL (EV-94
 * V3c, TST-BACK-03): active accounts only, roles by name, pages and order.
 */
describe.skipIf(!url)("NotificationRecipientDirectory on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let directory: NotificationRecipientDirectory;
  const roleIds = new Map<string, number>();

  const sorted = (ids: string[]) => [...ids].sort((a, b) => a.localeCompare(b));

  const addAccount = (
    id: string,
    name: string,
    state: { enabled?: boolean; deleted?: boolean } = {},
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}"."user"
              (id, "user", name, email, is_enabled, is_deleted)
       VALUES (:id, :id, :name, :id || '@uni.edu', :enabled, :deleted)`,
      {
        replacements: {
          id,
          name,
          enabled: state.enabled ?? true,
          deleted: state.deleted ?? false,
        },
      },
    );

  const assign = (userId: string, ...roles: string[]) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
       SELECT :userId, unnest(ARRAY[:roleIds]::int[])`,
      {
        replacements: { userId, roleIds: roles.map((r) => roleIds.get(r)) },
      },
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
    // The directory alone: the association of the roles to their accounts
    // must not depend on another repository loaded before it
    const { NotificationRecipientDirectory } = await import(
      "./NotificationRecipientDirectory.js"
    );
    directory = new NotificationRecipientDirectory();
  });

  beforeEach(async () => {
    // No role for a new account: each test gives the roles it reads
    await setup.query(
      `DELETE FROM "${SCHEMA}".configurations
        WHERE key = 'security.roles.sign_up_role_ids';
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".role, "${SCHEMA}".user_role
                CASCADE`,
    );
    roleIds.clear();
    for (const name of ["Student", "Teacher", "Administrator", "student"]) {
      const [row] = await setup.query<{ id: number }>(
        `INSERT INTO "${SCHEMA}".role (name) VALUES (:name) RETURNING id`,
        { replacements: { name }, type: QueryTypes.SELECT },
      );
      roleIds.set(name, row?.id ?? 0);
    }
    await addAccount("u-ana", "Ana");
    await addAccount("u-bruno", "Bruno");
    await addAccount("u-off", "Off", { enabled: false });
    await addAccount("u-gone", "Gone", { deleted: true });
    await addAccount("u-gone-off", "Gone off", {
      enabled: false,
      deleted: true,
    });
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("every active account", () => {
    it("is enabled and not deleted", async () => {
      expect(sorted(await directory.activeUserIds())).toEqual([
        "u-ana",
        "u-bruno",
      ]);
    });

    it("is none when no account is active", async () => {
      await setup.query(`UPDATE "${SCHEMA}"."user" SET is_enabled = false`);

      expect(await directory.activeUserIds()).toEqual([]);
    });
  });

  describe("the active accounts of roles", () => {
    beforeEach(async () => {
      await assign("u-ana", "Student", "Teacher");
      await assign("u-bruno", "Teacher");
      await assign("u-off", "Student");
      await assign("u-gone", "Student");
    });

    it("are the active holders of a role, without the disabled or deleted ones", async () => {
      expect(
        sorted(await directory.activeUserIdsWithRoles(["Student"])),
      ).toEqual(["u-ana"]);
    });

    it("count an account holding several of the roles once", async () => {
      expect(
        sorted(await directory.activeUserIdsWithRoles(["Student", "Teacher"])),
      ).toEqual(["u-ana", "u-bruno"]);
    });

    it("match the role name exactly, its case included", async () => {
      expect(await directory.activeUserIdsWithRoles(["student"])).toEqual([]);
      expect(await directory.activeUserIdsWithRoles(["Stud"])).toEqual([]);
    });

    it("are none for an unknown role, a role without holders or no role", async () => {
      expect(await directory.activeUserIdsWithRoles(["Nobody"])).toEqual([]);
      expect(await directory.activeUserIdsWithRoles(["Administrator"])).toEqual(
        [],
      );
      expect(await directory.activeUserIdsWithRoles([])).toEqual([]);
    });
  });

  describe("the active accounts among ids", () => {
    it("keep the active ones only, each once", async () => {
      expect(
        sorted(
          await directory.activeUserIdsAmong([
            "u-ana",
            "u-ana",
            "u-off",
            "u-gone",
            "u-gone-off",
            "u-nobody",
            "u-bruno",
          ]),
        ),
      ).toEqual(["u-ana", "u-bruno"]);
    });

    it("are none for no id, without a query", async () => {
      expect(await directory.activeUserIdsAmong([])).toEqual([]);
    });
  });

  describe("the search of the active accounts", () => {
    const search = (text: string | null, pageNumber = 1, pageSize = 10) =>
      directory.searchActiveUsers({ search: text, pageNumber, pageSize });

    beforeEach(async () => {
      await addAccount("u-zoe", "Zoe 100%");
      await addAccount("u-ana2", "Ana");
      await addAccount("u_x", "Xavier");
    });

    it("lists the active accounts by name, then id, with their total", async () => {
      const page = await search(null);

      expect(page.rows.map(({ id }) => id)).toEqual([
        "u-ana",
        "u-ana2",
        "u-bruno",
        "u_x",
        "u-zoe",
      ]);
      expect(page.total).toBe(5);
      expect(page.rows[0]).toEqual({
        id: "u-ana",
        name: "Ana",
        user: "u-ana",
        email: "u-ana@uni.edu",
      });
    });

    it("finds a part of the name or of the user name, whatever its case", async () => {
      expect((await search("BRU")).rows.map(({ id }) => id)).toEqual([
        "u-bruno",
      ]);
      expect((await search("ana2")).rows.map(({ id }) => id)).toEqual([
        "u-ana2",
      ]);
    });

    it("reads % and _ as they are typed", async () => {
      expect((await search("100%")).rows.map(({ id }) => id)).toEqual([
        "u-zoe",
      ]);
      expect((await search("u_")).rows.map(({ id }) => id)).toEqual(["u_x"]);
      expect((await search("%")).rows.map(({ id }) => id)).toEqual(["u-zoe"]);
    });

    it("never finds a disabled or deleted account, in the rows or the total", async () => {
      const page = await search("off");

      expect(page.rows).toEqual([]);
      expect(page.total).toBe(0);
      expect((await search("Gone")).total).toBe(0);
    });

    it("pages without losing or repeating an account, the total kept", async () => {
      const pages = await Promise.all([1, 2, 3].map((n) => search(null, n, 2)));

      expect(pages.map((p) => p.rows.map(({ id }) => id))).toEqual([
        ["u-ana", "u-ana2"],
        ["u-bruno", "u_x"],
        ["u-zoe"],
      ]);
      expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
      expect((await search(null, 4, 2)).rows).toEqual([]);
    });
  });

  describe("the roles", () => {
    const roles = (pageNumber = 1, pageSize = 10) =>
      directory.roles({ pageNumber, pageSize });

    it("are listed by name, then id, with their total", async () => {
      const page = await roles();

      // "student" and "Student": the collation of the base places them
      const byName = await setup.query<{ name: string }>(
        `SELECT name FROM "${SCHEMA}".role ORDER BY name, id`,
        { type: QueryTypes.SELECT },
      );
      expect(page.rows.map(({ name }) => name)).toEqual(
        byName.map(({ name }) => name),
      );
      expect(page.total).toBe(4);
      expect(page.rows[0]).toEqual({
        id: roleIds.get(page.rows[0]?.name ?? ""),
        name: page.rows[0]?.name,
      });
    });

    it("page without losing or repeating a role", async () => {
      const all = (await roles()).rows.map(({ id }) => id);
      const pages = await Promise.all([1, 2].map((n) => roles(n, 3)));

      expect(pages.flatMap((p) => p.rows.map(({ id }) => id))).toEqual(all);
      expect(pages.map((p) => p.total)).toEqual([4, 4]);
    });
  });
});
