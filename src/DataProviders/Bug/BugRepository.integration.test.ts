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
import type { BugDuplicateQuery } from "#src/Domain/Bug/Repository/IBugRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { BugRepositoryImpl } from "./BugRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const report = (
  fields: Partial<{
    title: string;
    createdById: string;
    reporterEmail: string;
    resolvedFile: { filePath: string; fileType: string };
  }> = {},
) => ({
  title: "Crash on save",
  description: "The model is lost",
  priority: "high" as const,
  category: "bug",
  component: "model" as const,
  createdById: "u-ana",
  reporterEmail: "ana@uni.edu",
  status: "pending",
  logComment: "Reported from the platform.",
  ...fields,
});

/**
 * Reports, their rejection and the search for a duplicate on PostgreSQL
 * (EV-94 V3c, TST-BACK-03). Status changes under a lock and the GitHub sync
 * are in BugStatusLock and BugSync.
 */
describe.skipIf(!url)("BugRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let bugs: BugRepositoryImpl;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const logsOf = (bugId: string) =>
    select<{ action: string; operator_id: string | null }>(
      `SELECT action, operator_id FROM "${SCHEMA}".bug_status_logs
        WHERE bug_id = :bugId ORDER BY id`,
      { bugId },
    );

  const statusOf = async (id: string) =>
    (
      await select<{ status: string }>(
        `SELECT status FROM "${SCHEMA}".bugs WHERE id = :id`,
        { id },
      )
    )[0]?.status;

  const countOf = async (table: string) =>
    (
      await select<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${SCHEMA}".${table}`,
      )
    )[0]?.n;

  const created = async (fields: Parameters<typeof report>[0] = {}) => {
    const response = await bugs.createBug(
      new RequestModel("tx", report(fields)),
    );
    const id = response.data?.id;
    if (!id) throw new Error(`bug not created: ${response.errorCode}`);
    return id;
  };

  const backdate = (id: string, createdAt: string) =>
    setup.query(
      `UPDATE "${SCHEMA}".bugs SET created_at = :createdAt WHERE id = :id`,
      { replacements: { id, createdAt } },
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
    const { registerBugAssociations } = await import("./BugAssociations.js");
    registerBugAssociations();
    const { BugRepositoryImpl } = await import("./BugRepository.js");
    bugs = new BugRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `DROP TRIGGER IF EXISTS refuse_insert ON "${SCHEMA}".bug_attachments;
       TRUNCATE "${SCHEMA}".bugs, "${SCHEMA}"."user" CASCADE;
       INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
         VALUES ('u-ana', 'ana', 'Ana', 'ana@uni.edu'),
                ('u-admin', 'admin', 'Admin', 'admin@uni.edu');`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a report", () => {
    it("writes the bug, its attachment and its log together, and keeps the text as reported", async () => {
      const response = await bugs.createBug(
        new RequestModel(
          "tx",
          report({
            resolvedFile: { filePath: "bugs/shot.png", fileType: "image/png" },
          }),
        ),
      );

      const bug = response.data;
      expect(bug).toMatchObject({
        title: "Crash on save",
        originalTitle: "Crash on save",
        originalDescription: "The model is lost",
        createdBy: { id: "u-ana", name: "Ana", email: "ana@uni.edu" },
      });
      expect(bug?.attachments).toHaveLength(1);
      expect(await logsOf(bug?.id ?? "")).toEqual([
        { action: "create", operator_id: "u-ana" },
      ]);
    });

    it("of a guest has no account, neither on the bug nor on its log", async () => {
      const id = await created({ createdById: "", reporterEmail: "g@x.org" });

      expect(
        await select(
          `SELECT created_by_id, reporter_email FROM "${SCHEMA}".bugs`,
        ),
      ).toEqual([{ created_by_id: null, reporter_email: "g@x.org" }]);
      expect(await logsOf(id)).toEqual([
        { action: "create", operator_id: null },
      ]);
    });

    it("leaves nothing when its attachment cannot be written", async () => {
      await setup.query(
        `CREATE OR REPLACE FUNCTION "${SCHEMA}".refuse() RETURNS trigger
           LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE TRIGGER refuse_insert BEFORE INSERT
           ON "${SCHEMA}".bug_attachments
           FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse();`,
      );

      const response = await bugs.createBug(
        new RequestModel(
          "tx",
          report({
            resolvedFile: { filePath: "bugs/shot.png", fileType: "image/png" },
          }),
        ),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(await countOf("bugs")).toBe(0);
      expect(await countOf("bug_status_logs")).toBe(0);
    });
  });

  describe("a rejection", () => {
    const reject = (id: string, adminId = "u-admin") =>
      bugs.rejectBug(
        new RequestModel("tx", { id, adminId, logComment: "Not a bug." }),
      );
    const restore = (id: string) =>
      bugs.restoreBug(
        new RequestModel("tx", {
          id,
          adminId: "u-admin",
          logComment: "A bug after all.",
        }),
      );

    it("moves a pending bug to rejected and back, each move logged with its operator", async () => {
      const id = await created();

      expect((await reject(id)).data?.status).toBe("rejected");
      expect(await statusOf(id)).toBe("rejected");
      expect((await restore(id)).data?.status).toBe("pending");
      expect(await statusOf(id)).toBe("pending");
      expect(await logsOf(id)).toEqual([
        { action: "create", operator_id: "u-ana" },
        { action: "reject", operator_id: "u-admin" },
        { action: "restore", operator_id: "u-admin" },
      ]);
    });

    it("logs an operator with no account as none, never a broken key", async () => {
      const id = await created();

      const response = await reject(id, "u-gone");

      expect(response.errorCode).toBeUndefined();
      expect((await logsOf(id)).at(-1)).toEqual({
        action: "reject",
        operator_id: null,
      });
    });

    it("refuses a bug whose status changed meanwhile, and writes nothing", async () => {
      const id = await created();
      await reject(id);

      const again = await reject(id);
      await setup.query(
        `UPDATE "${SCHEMA}".bugs SET status = 'open' WHERE id = :id`,
        { replacements: { id } },
      );
      const restored = await restore(id);

      expect(again.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(restored.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(await statusOf(id)).toBe("open");
      expect(await logsOf(id)).toHaveLength(2);
    });

    it("is not found for a bug that does not exist", async () => {
      const response = await reject("00000000-0000-4000-8000-000000000000");

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });
  });

  describe("the search for a duplicate", () => {
    const since = "2026-12-01T00:00:00Z";
    const query = (fields: Partial<BugDuplicateQuery> = {}) =>
      bugs.findRecentDuplicate(
        new RequestModel("tx", {
          title: "Crash on save",
          description: "The model is lost",
          category: "bug",
          reporterEmail: "ana@uni.edu",
          createdById: "u-ana",
          since: new Date(since),
          ...fields,
        }),
      );

    it("finds the newest same report of the account since the date given", async () => {
      const older = await created();
      const newer = await created();
      await backdate(older, "2026-12-02T00:00:00Z");
      await backdate(newer, "2026-12-03T00:00:00Z");

      expect((await query()).data?.id).toBe(newer);
    });

    it("ignores a report older than the date, or that differs", async () => {
      const id = await created();
      await created({ title: "Another crash" });
      await backdate(id, "2026-11-30T00:00:00Z");

      expect((await query()).data).toBeUndefined();
    });

    it("tells a guest's report from an account's report of the same address", async () => {
      const guest = await created({ createdById: "" });
      const account = await created();
      await backdate(guest, "2026-12-02T00:00:00Z");
      await backdate(account, "2026-12-03T00:00:00Z");

      expect((await query({ createdById: undefined })).data?.id).toBe(guest);
      expect((await query()).data?.id).toBe(account);
    });
  });
});
