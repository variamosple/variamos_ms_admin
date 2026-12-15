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
  vi,
} from "vitest";
import { BugFilter } from "#src/Domain/Bug/Entity/BugFilter.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { BugQueryRepositoryImpl } from "./BugQueryRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_query_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

interface StoredBug {
  title: string;
  description: string;
  status: string;
  priority: string;
  component: string | null;
  githubRepo: string | null;
  issue: number | null;
  reporterEmail: string | null;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

const stored = (fields: Partial<StoredBug> = {}): StoredBug => ({
  title: "Crash on save",
  description: "The model is lost",
  status: "open",
  priority: "medium",
  component: "model",
  githubRepo: "variamosple/VariaMosPLE",
  issue: null,
  reporterEmail: null,
  createdById: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  ...fields,
});

const byTextDescending = (a: string, b: string) => {
  if (a === b) return 0;
  return a < b ? 1 : -1;
};

const ids = (bugs: { id: string }[] | null | undefined) =>
  (bugs ?? []).map(({ id }) => id);

/**
 * The bug lists, one bug and its history on PostgreSQL (EV-94 V3c,
 * TST-BACK-03): filters, pages and their order, totals.
 */
describe.skipIf(!url)("BugQueryRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let queries: BugQueryRepositoryImpl;
  let nextIssue = 1;

  const insert = async (fields: Partial<StoredBug> = {}) => {
    const bug = stored(fields);
    const [row] = await setup.query<{ id: string }>(
      `INSERT INTO "${SCHEMA}".bugs
         (title, description, status, priority, component, github_repo,
          git_issue_number, reporter_email, created_by_id, created_at,
          updated_at)
       VALUES (:title, :description, :status, :priority, :component,
               :githubRepo, :issue, :reporterEmail, :createdById,
               :createdAt, :updatedAt)
       RETURNING id`,
      { type: QueryTypes.SELECT, replacements: { ...bug } },
    );
    if (!row) throw new Error("bug not inserted");
    return row.id;
  };

  // A bug that has its GitHub issue, as the bug list shows
  const onGitHub = (fields: Partial<StoredBug> = {}) =>
    insert({ issue: nextIssue++, ...fields });

  const list = (fields: ConstructorParameters<typeof BugFilter>[0] = {}) =>
    queries.queryBugs(new RequestModel("tx", new BugFilter(fields)));

  const localList = (fields: ConstructorParameters<typeof BugFilter>[0] = {}) =>
    queries.queryLocalBugs(new RequestModel("tx", new BugFilter(fields)));

  const assign = (bugId: string, userId: string) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".bug_assignees (bug_id, user_id)
       VALUES (:bugId, :userId)`,
      { replacements: { bugId, userId } },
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
    const { BugQueryRepositoryImpl } = await import("./BugQueryRepository.js");
    queries = new BugQueryRepositoryImpl();
  });

  beforeEach(async () => {
    nextIssue = 1;
    await setup.query(
      `TRUNCATE "${SCHEMA}".bugs, "${SCHEMA}"."user" CASCADE;
       INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
         VALUES ('u-ana', 'ana', 'Ana', 'ana@uni.edu'),
                ('u-zoe', 'zoe', 'Zoe', 'zoe@uni.edu'),
                ('u-ben', 'ben', 'Ben', 'ben@uni.edu');`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the bug list", () => {
    it("lists only the bugs that have their GitHub issue", async () => {
      const issued = await onGitHub();
      await insert({ issue: null });
      await insert({ githubRepo: null, issue: 7 });

      const response = await list();

      expect(ids(response.data)).toEqual([issued]);
      expect(response.totalCount).toBe(1);
    });

    it("combines the status, the priority and the component", async () => {
      const wanted = await onGitHub({
        status: "open",
        priority: "high",
        component: "language",
      });
      await onGitHub({
        status: "resolved",
        priority: "high",
        component: "language",
      });
      await onGitHub({
        status: "open",
        priority: "low",
        component: "language",
      });
      await onGitHub({
        status: "open",
        priority: "high",
        component: "model",
      });

      const response = await list({
        status: "open",
        priority: "high",
        component: "language",
      });

      expect(ids(response.data)).toEqual([wanted]);
    });

    it("keeps to the managed repositories, unless one repository is asked", async () => {
      const ple = await onGitHub({ githubRepo: "variamosple/VariaMosPLE" });
      const admin = await onGitHub({
        githubRepo: "variamosple/VariaMosAdmin",
        createdAt: "2026-12-02T10:00:00Z",
      });
      const other = await onGitHub({ githubRepo: "someone/else" });

      expect(
        ids((await list({ managedRepos: ["variamosple/VariaMosPLE"] })).data),
      ).toEqual([ple]);
      expect(
        ids(
          (
            await list({
              managedRepos: [
                "variamosple/VariaMosPLE",
                "variamosple/VariaMosAdmin",
              ],
            })
          ).data,
        ),
      ).toEqual([admin, ple]);
      expect(
        ids(
          (
            await list({
              repo: "someone/else",
              managedRepos: ["variamosple/VariaMosPLE"],
            })
          ).data,
        ),
      ).toEqual([other]);
    });

    it("lists the bugs assigned to an administrator, and none for an administrator without any", async () => {
      const first = await onGitHub();
      const second = await onGitHub({ createdAt: "2026-12-02T10:00:00Z" });
      await onGitHub();
      await assign(first, "u-ana");
      await assign(second, "u-ana");
      await assign(second, "u-zoe");

      const ana = await list({ assigneeId: "u-ana" });
      const ben = await list({
        assigneeId: "u-ben",
        pageNumber: 1,
        pageSize: 5,
      });

      expect(ids(ana.data)).toEqual([second, first]);
      expect(ben.errorCode).toBeUndefined();
      expect(ben.data).toEqual([]);
      expect(ben.totalCount).toBe(0);
    });

    it("searches the title and the description without case, with % and _ read as such", async () => {
      const inTitle = await onGitHub({ title: "Feature MODEL crashes" });
      const inText = await onGitHub({
        description: "the model crashes on load",
        createdAt: "2026-12-02T10:00:00Z",
      });
      const percent = await onGitHub({ title: "Loads 100% of the CPU" });
      await onGitHub({ title: "Loads 1000 of the files" });
      await onGitHub({ title: "Slow menu", description: "a_b" });

      expect(ids((await list({ search: "model CRASH" })).data)).toEqual([
        inText,
        inTitle,
      ]);
      expect(ids((await list({ search: "100%" })).data)).toEqual([percent]);
      expect(ids((await list({ search: "a_c" })).data)).toEqual([]);
    });

    it("finds a bug by its issue number, and reads a number too big for an issue as text", async () => {
      await onGitHub();
      await onGitHub();
      const third = await onGitHub();
      const titled = await onGitHub({ title: "Error 99999999999999999999" });

      expect(ids((await list({ search: "3" })).data)).toEqual([third]);

      const tooBig = await list({ search: "99999999999999999999" });
      expect(tooBig.errorCode).toBeUndefined();
      expect(ids(tooBig.data)).toEqual([titled]);
    });

    it("pages newest first, bugs created at the same time by id, without loss or repeat", async () => {
      const sameTime = "2026-12-05T08:00:00Z";
      const created = [
        await onGitHub({ createdAt: "2026-12-01T08:00:00Z" }),
        await onGitHub({ createdAt: sameTime }),
        await onGitHub({ createdAt: sameTime }),
        await onGitHub({ createdAt: sameTime }),
        await onGitHub({ createdAt: "2026-12-09T08:00:00Z" }),
      ];
      await onGitHub({ status: "resolved", createdAt: "2026-12-10T08:00:00Z" });
      const [oldest, , , , newest] = created;
      // Ids compared as PostgreSQL compares uuids: their lower-case text
      const tied = created.slice(1, 4).sort(byTextDescending);

      const pages = [
        await list({ status: "open", pageNumber: 1, pageSize: 2 }),
        await list({ status: "open", pageNumber: 2, pageSize: 2 }),
        await list({ status: "open", pageNumber: 3, pageSize: 2 }),
      ];

      expect(pages.flatMap(({ data }) => ids(data))).toEqual([
        newest,
        ...tied,
        oldest,
      ]);
      expect(pages.map(({ totalCount }) => totalCount)).toEqual([5, 5, 5]);
    });

    it("gives every matching bug without a page", async () => {
      for (let i = 0; i < 4; i++) await onGitHub();

      const response = await list();

      expect(response.data).toHaveLength(4);
      expect(response.totalCount).toBe(4);
    });

    it("gives each bug its GitHub fields, its creator and its assignees by name", async () => {
      const id = await onGitHub({ createdById: "u-ana", issue: 42 });
      await assign(id, "u-zoe");
      await assign(id, "u-ben");

      const [bug] = (await list()).data ?? [];

      expect(bug?.gitIssueNumber).toBe(42);
      expect(bug?.createdBy).toEqual({
        id: "u-ana",
        name: "Ana",
        email: "ana@uni.edu",
      });
      expect(bug?.assignedAdmins).toEqual([
        { id: "u-ben", name: "Ben" },
        { id: "u-zoe", name: "Zoe" },
      ]);
    });
  });

  describe("the list of local reports", () => {
    it("lists the reports that have a reporter, with or without their issue", async () => {
      const local = await insert({
        githubRepo: null,
        reporterEmail: "guest@mail.com",
        status: "pending",
      });
      const issued = await onGitHub({
        reporterEmail: "ana@uni.edu",
        createdAt: "2026-12-02T10:00:00Z",
      });
      await onGitHub({ reporterEmail: null });

      const response = await localList();

      expect(ids(response.data)).toEqual([issued, local]);
      expect(response.totalCount).toBe(2);
    });

    it("searches the reporter address too, and filters by repository", async () => {
      const guest = await insert({
        githubRepo: null,
        reporterEmail: "Guest@Mail.com",
      });
      await insert({ githubRepo: null, reporterEmail: "ana@uni.edu" });
      const ple = await insert({
        reporterEmail: "ana@uni.edu",
        status: "pending",
      });

      expect(ids((await localList({ search: "guest@" })).data)).toEqual([
        guest,
      ]);
      expect(
        ids(
          (
            await localList({
              repo: "variamosple/VariaMosPLE",
              status: "pending",
            })
          ).data,
        ),
      ).toEqual([ple]);
    });

    it("pages with the total of the filters", async () => {
      for (let i = 0; i < 3; i++) {
        await insert({ githubRepo: null, reporterEmail: `r${i}@mail.com` });
      }
      await insert({
        githubRepo: null,
        reporterEmail: "other@mail.com",
        priority: "high",
      });

      const response = await localList({
        priority: "medium",
        pageNumber: 2,
        pageSize: 2,
      });

      expect(response.data).toHaveLength(1);
      expect(response.totalCount).toBe(3);
    });
  });

  describe("one bug", () => {
    it("comes with its attachments, its creator and its assignees", async () => {
      const id = await insert({ createdById: "u-ana" });
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_attachments (file_path, file_type, bug_id)
         VALUES ('/files/a.png', 'image/png', :id),
                ('/files/b.pdf', 'application/pdf', :id)`,
        { replacements: { id } },
      );
      await assign(id, "u-zoe");

      const bug = (await queries.findById(new RequestModel("tx", id))).data;

      expect(bug?.id).toBe(id);
      expect(
        bug?.attachments
          ?.map(({ filePath }) => filePath)
          .sort(byTextDescending),
      ).toEqual(["/files/b.pdf", "/files/a.png"]);
      expect(bug?.createdBy?.name).toBe("Ana");
      expect(bug?.assignedAdmins).toEqual([{ id: "u-zoe", name: "Zoe" }]);
    });

    it("gives the reporter address when the creator account has none to give", async () => {
      await setup.query(
        `UPDATE "${SCHEMA}"."user" SET email = '' WHERE id = 'u-ben'`,
      );
      const id = await insert({
        createdById: "u-ben",
        reporterEmail: "ben@mail.com",
      });

      const bug = (await queries.findById(new RequestModel("tx", id))).data;

      expect(bug?.createdBy).toEqual({
        id: "u-ben",
        name: "Ben",
        email: "ben@mail.com",
      });
    });

    it("is null when no bug has the id, and asked for without an id", async () => {
      const missing = await queries.findById(
        new RequestModel("tx", "00000000-0000-4000-8000-000000000000"),
      );
      const noId = await queries.findById(new RequestModel("tx", ""));

      expect(missing.errorCode).toBeUndefined();
      expect(missing.data).toBeNull();
      expect(noId.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });

  describe("a status stored outside the list", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      // The logger the repository loaded, after the modules were reset
      const logger = (await import("#src/common/logger.js")).default;
      warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it("leaves the bug list whole: the bug shown as stored and flagged", async () => {
      const valid = await onGitHub({ createdAt: "2026-12-01T10:00:00Z" });
      const odd = await onGitHub({
        status: "Open",
        createdAt: "2026-12-02T10:00:00Z",
      });

      const response = await list();

      expect(response.errorCode).toBeUndefined();
      expect(ids(response.data)).toEqual([odd, valid]);
      expect(
        response.data?.map(({ status, statusValid }) => [status, statusValid]),
      ).toEqual([
        ["Open", false],
        ["open", true],
      ]);
      expect(response.totalCount).toBe(2);
    });

    it("logs the bug and its status, once per read", async () => {
      const odd = await onGitHub({ status: "wontfix\nforged line" });

      await list();

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain(odd);
      expect(line).toContain(JSON.stringify("wontfix\nforged line"));
      expect(line).not.toContain("\n");
    });

    it("leaves the local list and the bug itself readable", async () => {
      const odd = await insert({
        status: "triaged",
        reporterEmail: "ana@uni.edu",
      });

      const local = await localList();
      const one = await queries.findById(new RequestModel("tx", odd));

      expect(local.errorCode).toBeUndefined();
      expect(local.data?.map(({ statusValid }) => statusValid)).toEqual([
        false,
      ]);
      expect(one.errorCode).toBeUndefined();
      expect(one.data).toMatchObject({ status: "triaged", statusValid: false });
    });
  });

  describe("a malformed reporter address", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      // The logger the repository loaded, after the modules were reset
      const logger = (await import("#src/common/logger.js")).default;
      warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it("leaves the bug list whole: the address shown as stored and flagged", async () => {
      const guest = await onGitHub({
        reporterEmail: " Guest@Uni.edu ",
        createdAt: "2026-12-01T10:00:00Z",
      });
      const odd = await onGitHub({
        reporterEmail: "guest at uni",
        createdAt: "2026-12-02T10:00:00Z",
      });
      const member = await onGitHub({
        createdById: "u-ana",
        createdAt: "2026-12-03T10:00:00Z",
      });

      const response = await list();

      expect(response.errorCode).toBeUndefined();
      expect(ids(response.data)).toEqual([member, odd, guest]);
      expect(
        response.data?.map(({ reporterEmail, reporterEmailValid }) => [
          reporterEmail,
          reporterEmailValid,
        ]),
      ).toEqual([
        [undefined, undefined],
        ["guest at uni", false],
        ["guest@uni.edu", true],
      ]);
      expect(response.totalCount).toBe(3);
    });

    it("logs the bug, never the address, once per read", async () => {
      const odd = await onGitHub({ reporterEmail: "secret\nforged line" });

      await list();

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toBe(`[bugs] bug ${odd} has a malformed reporter address`);
    });

    it("leaves the local list and the bug itself readable", async () => {
      const odd = await insert({ reporterEmail: "guest@" });

      const local = await localList();
      const one = await queries.findById(new RequestModel("tx", odd));

      expect(local.errorCode).toBeUndefined();
      expect(
        local.data?.map(({ reporterEmail, reporterEmailValid }) => [
          reporterEmail,
          reporterEmailValid,
        ]),
      ).toEqual([["guest@", false]]);
      expect(one.errorCode).toBeUndefined();
      expect(one.data).toMatchObject({
        reporterEmail: "guest@",
        reporterEmailValid: false,
      });
    });
  });

  describe("the rejected bugs to purge", () => {
    it("are the rejected bugs last changed strictly before the date", async () => {
      const old = await insert({
        status: "rejected",
        updatedAt: "2026-11-01T00:00:00Z",
      });
      await insert({ status: "rejected", updatedAt: "2026-11-15T00:00:00Z" });
      await insert({ status: "rejected", updatedAt: "2026-11-20T00:00:00Z" });
      await insert({ status: "pending", updatedAt: "2026-10-01T00:00:00Z" });
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_attachments (file_path, file_type, bug_id)
         VALUES ('/files/a.png', 'image/png', :old)`,
        { replacements: { old } },
      );

      const response = await queries.findExpiredRejectedBugs(
        new RequestModel("tx", new Date("2026-11-15T00:00:00Z")),
      );

      expect(ids(response.data)).toEqual([old]);
      expect(response.data?.[0]?.attachments).toHaveLength(1);
    });
  });

  describe("the history", () => {
    it("gives the changes of the bug in order, with the name of who made them", async () => {
      const id = await insert();
      const other = await insert();
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_status_logs
           (action, comment, bug_id, operator_id, created_at)
         VALUES ('open', 'Looks right', :id, 'u-zoe', '2026-12-03T00:00:00Z'),
                ('pending', 'Reported', :id, 'u-ana', '2026-12-01T00:00:00Z'),
                ('resolved', NULL, :id, NULL, '2026-12-05T00:00:00Z'),
                ('pending', 'Elsewhere', :other, 'u-ana', '2026-12-02T00:00:00Z')`,
        { replacements: { id, other } },
      );

      const history = (await queries.queryHistory(new RequestModel("tx", id)))
        .data;

      expect(history?.map(({ status }) => status)).toEqual([
        "pending",
        "open",
        "resolved",
      ]);
      expect(history?.[0]?.changedBy).toEqual({ id: "u-ana", name: "Ana" });
      expect(history?.[2]?.changedById).toBe("");
      expect(history?.[2]?.changedBy).toBeUndefined();
    });

    it("keeps changes made at the same time in their order of writing", async () => {
      const id = await insert();
      // Stored in the other order of their ids
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_status_logs (id, action, bug_id, created_at)
         VALUES (9, 'resolved', :id, '2026-12-05T00:00:00Z'),
                (8, 'in_progress', :id, '2026-12-05T00:00:00Z'),
                (7, 'open', :id, '2026-12-05T00:00:00Z')`,
        { replacements: { id } },
      );

      const history = (await queries.queryHistory(new RequestModel("tx", id)))
        .data;

      expect(history?.map(({ status }) => status)).toEqual([
        "open",
        "in_progress",
        "resolved",
      ]);
    });

    it("keeps a change when its author account is deleted", async () => {
      const id = await insert();
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_status_logs (action, bug_id, operator_id)
         VALUES ('open', :id, 'u-zoe');
         DELETE FROM "${SCHEMA}"."user" WHERE id = 'u-zoe';`,
        { replacements: { id } },
      );

      const history = (await queries.queryHistory(new RequestModel("tx", id)))
        .data;

      expect(history).toHaveLength(1);
      expect(history?.[0]?.changedBy).toBeUndefined();
    });
  });
});
