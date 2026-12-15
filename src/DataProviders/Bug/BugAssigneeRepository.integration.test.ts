import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { QueryTypes, Sequelize, type Transaction } from "sequelize";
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
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { BugAssigneeRepositoryImpl } from "./BugAssigneeRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_assignee_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const UNKNOWN_BUG = "00000000-0000-4000-8000-000000000000";

/**
 * The administrators assigned to a bug, and those who can be, on PostgreSQL
 * (EV-94 V3c, TST-BACK-03): a new list replaces the old one, alone or at the
 * same time as another.
 */
describe.skipIf(!url)("BugAssigneeRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let assignees: BugAssigneeRepositoryImpl;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const insertBug = async () => {
    const [row] = await select<{ id: string }>(
      `INSERT INTO "${SCHEMA}".bugs (title, description, status)
       VALUES ('Crash on save', 'The model is lost', 'open') RETURNING id`,
    );
    if (!row) throw new Error("bug not inserted");
    return row.id;
  };

  const assign = (bugId: string, userIds: string[], assignedBy?: string) =>
    assignees.setAssignees(
      new RequestModel("tx", { bugId, userIds, assignedBy }),
    );

  const stored = (bugId: string) =>
    select<{ user_id: string; assigned_by: string | null }>(
      `SELECT user_id, assigned_by FROM "${SCHEMA}".bug_assignees
        WHERE bug_id = :bugId ORDER BY user_id`,
      { bugId },
    );

  const heldIds = async (bugId: string) =>
    (await stored(bugId)).map(({ user_id }) => user_id);

  // Sessions of the test database waiting for a lock on the test schema
  const waiting = async () =>
    (
      await select<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE :schema`,
        { schema: `%${SCHEMA}%` },
      )
    )[0]?.n ?? 0;

  const untilWaiting = async (count: number) => {
    for (let i = 0; i < 100 && (await waiting()) < count; i++) {
      await sleep(20);
    }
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
    const { BugAssigneeRepositoryImpl } = await import(
      "./BugAssigneeRepository.js"
    );
    assignees = new BugAssigneeRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}".bugs, "${SCHEMA}"."user", "${SCHEMA}".role,
                "${SCHEMA}".permission CASCADE;
       INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
         VALUES ('u-zoe', 'zoe', 'Zoe', 'zoe@uni.edu'),
                ('u-ana', 'ana', 'Ana', 'ana@uni.edu'),
                ('u-ben', 'ben', 'Ben', 'ben@uni.edu'),
                ('u-boss', 'boss', 'Boss', 'boss@uni.edu');`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a new list of assignees", () => {
    it("replaces the old one: the others removed, the missing added, the kept ones unchanged", async () => {
      const bug = await insertBug();
      await assign(bug, ["u-ana", "u-zoe"], "u-boss");

      const response = await assign(bug, ["u-zoe", "u-ben"], "u-ana");

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toEqual([
        { id: "u-ben", name: "Ben" },
        { id: "u-zoe", name: "Zoe" },
      ]);
      expect(await stored(bug)).toEqual([
        { user_id: "u-ben", assigned_by: "u-ana" },
        { user_id: "u-zoe", assigned_by: "u-boss" },
      ]);
    });

    it("empty, removes every assignee of this bug only", async () => {
      const bug = await insertBug();
      const other = await insertBug();
      await assign(bug, ["u-ana", "u-zoe"]);
      await assign(other, ["u-ana"]);

      const response = await assign(bug, []);

      expect(response.data).toEqual([]);
      expect(await heldIds(bug)).toEqual([]);
      expect(await heldIds(other)).toEqual(["u-ana"]);
    });

    it("keeps no author when none is given", async () => {
      const bug = await insertBug();

      await assign(bug, ["u-ana"]);

      expect(await stored(bug)).toEqual([
        { user_id: "u-ana", assigned_by: null },
      ]);
    });

    it("with an unknown account is refused as not found, and the old list stays whole", async () => {
      const bug = await insertBug();
      await assign(bug, ["u-ana"]);

      const response = await assign(bug, ["u-ben", "u-ghost"]);

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(await heldIds(bug)).toEqual(["u-ana"]);
    });

    it("for an unknown bug is refused as not found", async () => {
      const response = await assign(UNKNOWN_BUG, ["u-ana"]);

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });

    it("is refused without a bug id", async () => {
      const response = await assign("", ["u-ana"]);

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("given the same list twice at once, keeps it once without failing", async () => {
      const bug = await insertBug();

      const answers = await Promise.all([
        assign(bug, ["u-ana", "u-zoe"]),
        assign(bug, ["u-ana", "u-zoe"]),
        assign(bug, ["u-ana", "u-zoe"]),
      ]);

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(await heldIds(bug)).toEqual(["u-ana", "u-zoe"]);
    });

    it("given at the same time as another list, leaves one of the two lists, never a mix", async () => {
      const bug = await insertBug();

      // A transaction holds the bug row: both changes start, then wait
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = setup.transaction(async (transaction: Transaction) => {
        await setup.query(
          `SELECT id FROM "${SCHEMA}".bugs WHERE id = :bug FOR UPDATE`,
          { replacements: { bug }, transaction },
        );
        locked();
        await held;
      });
      await isLocked;
      const changes = Promise.all([
        assign(bug, ["u-ana"]),
        assign(bug, ["u-zoe"]),
      ]);
      await untilWaiting(2);
      release();
      await holder;
      const answers = await changes;

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
      ]);
      expect([["u-ana"], ["u-zoe"]]).toContainEqual(await heldIds(bug));
    });
  });

  describe("the administrators who can be assigned", () => {
    let roles = 0;

    const grant = async (userId: string, permissions: string[]) => {
      roles += 1;
      const [role] = await select<{ id: number }>(
        `INSERT INTO "${SCHEMA}".role (name) VALUES (:name) RETURNING id`,
        { name: `Role ${roles}` },
      );
      await setup.query(
        `INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
         VALUES (:userId, :roleId)`,
        { replacements: { userId, roleId: role?.id } },
      );
      for (const name of permissions) {
        await setup.query(
          `INSERT INTO "${SCHEMA}".permission (name) VALUES (:name)
           ON CONFLICT (name) DO NOTHING;
           INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           SELECT :roleId, id FROM "${SCHEMA}".permission WHERE name = :name`,
          { replacements: { name, roleId: role?.id } },
        );
      }
      return role?.id;
    };

    const assignable = async () =>
      (
        await assignees.queryUsersWithPermission(
          new RequestModel("tx", "bugs::update"),
        )
      ).data;

    it("are the enabled accounts that hold the permission, once each, by name", async () => {
      await grant("u-zoe", ["bugs::update"]);
      await grant("u-ana", ["bugs::update", "bugs::query"]);
      // A second role with the same permission: listed once
      await grant("u-ana", ["bugs::update"]);
      await grant("u-ben", ["bugs::query"]);

      expect(await assignable()).toEqual([
        { id: "u-ana", name: "Ana" },
        { id: "u-zoe", name: "Zoe" },
      ]);
    });

    it("leave out disabled and deleted accounts", async () => {
      await grant("u-zoe", ["bugs::update"]);
      await grant("u-ana", ["bugs::update"]);
      await grant("u-ben", ["bugs::update"]);
      await setup.query(
        `UPDATE "${SCHEMA}"."user" SET is_enabled = false WHERE id = 'u-ana';
         UPDATE "${SCHEMA}"."user" SET is_deleted = true WHERE id = 'u-ben';`,
      );

      expect(await assignable()).toEqual([{ id: "u-zoe", name: "Zoe" }]);
    });

    it("are none for a permission nobody holds", async () => {
      await grant("u-zoe", ["bugs::update"]);

      const response = await assignees.queryUsersWithPermission(
        new RequestModel("tx", "bugs::sync"),
      );

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toEqual([]);
    });
  });
});
