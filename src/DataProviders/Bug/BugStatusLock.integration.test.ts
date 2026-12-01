import { readFileSync } from "node:fs";
import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type {
  IBugRepository,
  LockedStatusChange,
} from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { RequestModel as RequestModelType } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_status_lock";
const REPO = "variamosple/VariaMosPLE";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-10-18.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/** A promise and the function that settles it, to hold a change midway. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

const pause = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Status changes on PostgreSQL, with its uuid ids and text statuses (the
 * lesson of ADR-0094): a second change of a bug waits for the first one's
 * lock, then finds the status it wrote (EV-145, MET-04, MET-05, MET-12).
 */
describe.skipIf(!url)(
  "Bug status changes under a row lock (2026-12-01)",
  () => {
    let setup: Sequelize;
    let orm: Sequelize;
    let bugs: IBugRepository;
    let RequestModel: typeof RequestModelType;

    const newBug = async (status: string, issueNumber: number) => {
      const [row] = await setup.query<{ id: string }>(
        `INSERT INTO "${SCHEMA}".bugs
         (title, description, status, github_repo, git_issue_number)
       VALUES ('Crash', 'It crashes', :status, :repo, :issueNumber)
       RETURNING id`,
        {
          type: QueryTypes.SELECT,
          replacements: { status, repo: REPO, issueNumber },
        },
      );
      if (!row) throw new Error("bug not inserted");
      return row.id;
    };

    const statusOf = async (id: string) =>
      (
        await setup.query<{ status: string }>(
          `SELECT status FROM "${SCHEMA}".bugs WHERE id = :id`,
          { type: QueryTypes.SELECT, replacements: { id } },
        )
      )[0]?.status;

    const countOf = async (table: string, id: string) =>
      (
        await setup.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "${SCHEMA}".${table} WHERE bug_id = :id`,
          { type: QueryTypes.SELECT, replacements: { id } },
        )
      )[0]?.n;

    const approval = (id: string): LockedStatusChange => ({
      update: { id, status: "open", adminId: "", comment: "Approved." },
      note: "[Audit] Approved.",
    });

    beforeAll(async () => {
      setup = new Sequelize(url as string, { logging: false });
      await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
      await setup.query(productionSchema());
      await runMigrations(setup, SCHEMA);
      await setup.query(
        `ALTER TABLE "${SCHEMA}"."user" ADD COLUMN "name" text, ADD COLUMN "email" text`,
      );

      // The bug models are bound to the connection read from the environment
      // when they load: point it at the test schema, then load them again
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
      RequestModel = (await import("#src/Domain/Core/Entity/RequestModel.js"))
        .RequestModel;
    });

    afterAll(async () => {
      await orm?.close();
      await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await setup?.close();
    });

    it("lets two approvals of one bug do their work one after the other", async () => {
      const id = await newBug("pending", 101);
      const held = gate();
      const entered = gate();
      const secondWork = vi.fn(async () => approval(id));

      const first = bugs.changeStatus(
        new RequestModel("tx-1", { id, from: "pending" }),
        async () => {
          entered.open();
          await held.opened;
          return approval(id);
        },
      );
      await entered.opened;
      const second = bugs.changeStatus(
        new RequestModel("tx-2", { id, from: "pending" }),
        secondWork,
      );
      // The second change waits on the row the first one holds
      await pause(200);
      expect(secondWork).not.toHaveBeenCalled();

      held.open();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult.errorCode).toBeUndefined();
      expect(secondResult.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(secondWork).not.toHaveBeenCalled();
      expect(await statusOf(id)).toBe("open");
      expect(await countOf("bug_status_logs", id)).toBe(1);
      expect(await countOf("bug_notes", id)).toBe(1);
    });

    it("leaves an approved bug when its rejection waited for the approval", async () => {
      const id = await newBug("pending", 102);
      const held = gate();
      const entered = gate();

      const approving = bugs.changeStatus(
        new RequestModel("tx-1", { id, from: "pending" }),
        async () => {
          entered.open();
          await held.opened;
          return approval(id);
        },
      );
      await entered.opened;
      const rejecting = bugs.rejectBug(
        new RequestModel("tx-2", { id, adminId: "", logComment: "Spam." }),
      );
      await pause(100);
      held.open();

      const [, rejected] = await Promise.all([approving, rejecting]);
      expect(rejected.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(await statusOf(id)).toBe("open");
    });

    it("writes nothing when the work refuses the change", async () => {
      const id = await newBug("pending", 103);

      const res = await bugs.changeStatus(
        new RequestModel("tx", { id, from: "pending" }),
        async () => "GitHub refused.",
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(await statusOf(id)).toBe("pending");
      expect(await countOf("bug_status_logs", id)).toBe(0);
      expect(await countOf("bug_notes", id)).toBe(0);
    });

    it("keeps the status an administrator set while the sync read the old one", async () => {
      const id = await newBug("closed", 104);
      const { Bug } = await import("#src/Domain/Bug/Entity/Bug.js");
      const fromIssue: Bug = Bug.builder()
        .setTitle("Crash")
        .setDescription("It crashes")
        .setPriority("medium")
        .setStatus("in_progress")
        .setGithubRepo(REPO)
        .setGitIssueNumber(104)
        .setGithubCreator("System")
        .setGithubHtmlUrl("")
        .setCreatedAt(new Date("2026-11-01T10:00:00Z"))
        .build();

      // The pass read it in progress; an administrator closed it since
      const res = await bugs.saveOrUpdateBug(
        new RequestModel("tx-sync", fromIssue),
        "in_progress",
      );

      expect(res.errorCode).toBeUndefined();
      expect(await statusOf(id)).toBe("closed");
    });
  },
);
