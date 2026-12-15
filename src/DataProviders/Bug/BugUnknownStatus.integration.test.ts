import { readFileSync } from "node:fs";
import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import type { BugLifecycleUseCase as BugLifecycleUseCaseType } from "#src/Domain/Bug/UseCase/BugLifecycleUseCase.js";
import type { RequestModel as RequestModelType } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_unknown_status";
const REPO = "variamosple/VariaMosPLE";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-10-18.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

/**
 * The way out of a status stored outside the list (EV-94, after
 * REP-2026-12-15-008), through the use case and the repositories on
 * PostgreSQL: the stored text is read, compared and written as it is.
 */
describe.skipIf(!url)(
  "A bug status stored outside the list (2026-12-16)",
  () => {
    let setup: Sequelize;
    let orm: Sequelize;
    let lifecycle: BugLifecycleUseCaseType;
    let RequestModel: typeof RequestModelType;
    const issues = mock<IIssueTrackerService>();
    // Runs between the read of the bug and its locked write, when set
    let afterRead: (() => Promise<void>) | undefined;

    const newBug = async (status: string, issueNumber: number | null) => {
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

    const rowsOf = <T extends object>(sql: string, id: string) =>
      setup.query<T>(sql, { type: QueryTypes.SELECT, replacements: { id } });

    const statusOf = async (id: string) =>
      (
        await rowsOf<{ status: string }>(
          `SELECT status FROM "${SCHEMA}".bugs WHERE id = :id`,
          id,
        )
      )[0]?.status;

    const historyOf = (id: string) =>
      rowsOf<{ action: string; comment: string | null }>(
        `SELECT action, comment FROM "${SCHEMA}".bug_status_logs
        WHERE bug_id = :id ORDER BY id`,
        id,
      );

    const notesOf = (id: string) =>
      rowsOf<{ body: string; kind: string }>(
        `SELECT body, kind FROM "${SCHEMA}".bug_notes
        WHERE bug_id = :id ORDER BY id`,
        id,
      );

    const journalOf = (id: string) =>
      rowsOf<{ outcome: string; before: unknown; after: unknown }>(
        `SELECT outcome, before, after FROM "${SCHEMA}".admin_activity_logs
        WHERE entity_type = 'bug' AND entity_id = :id ORDER BY id`,
        id,
      );

    const change = (id: string, status: string, comment?: string) =>
      lifecycle.updateStatus(
        new RequestModel("tx", { id, status, adminId: "", comment }),
      );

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
      const { BugQueryRepositoryImpl } = await import(
        "./BugQueryRepository.js"
      );
      const { BugAttachmentRepositoryImpl } = await import(
        "./BugAttachmentRepository.js"
      );
      const { BugNoteRepositoryImpl } = await import("./BugNoteRepository.js");
      const { ActivityJournalRepositoryImpl } = await import(
        "../Activity/ActivityJournalRepository.js"
      );
      const { BugLifecycleUseCase } = await import(
        "#src/Domain/Bug/UseCase/BugLifecycleUseCase.js"
      );
      RequestModel = (await import("#src/Domain/Core/Entity/RequestModel.js"))
        .RequestModel;

      const queries = new BugQueryRepositoryImpl();
      const read = queries.findById.bind(queries);
      queries.findById = async (request) => {
        const found = await read(request);
        await afterRead?.();
        return found;
      };
      const githubConfig = mock<IBugTrackerConfig>();
      githubConfig.getGitHubManagedRepos.mockReturnValue([REPO]);
      lifecycle = new BugLifecycleUseCase({
        repositories: {
          bugs: new BugRepositoryImpl(),
          queries,
          attachments: new BugAttachmentRepositoryImpl(),
          notes: new BugNoteRepositoryImpl(),
        },
        issueTrackerService: issues,
        storageService: mock<IStorageService>(),
        githubConfig,
        tokenResolver: { resolveGitHubToken: async () => "token" },
        journal: new ActivityJournalRepositoryImpl(setup, SCHEMA),
        logger: mock<ILogger>(),
        schedule: { getRejectedRetentionDays: async () => 7 },
      });
      issues.closeIssue.mockResolvedValue(true);
      issues.reopenIssue.mockResolvedValue(true);
      issues.removeLabel.mockResolvedValue(true);
    });

    afterAll(async () => {
      await orm?.close();
      await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await setup?.close();
    });

    it("is read as stored, then set to a status of the list with its history, note and journal", async () => {
      const stored = "Fixed\nby hand";
      const id = await newBug(stored, 301);

      const read = await lifecycle.updateStatus(
        new RequestModel("tx", { id, status: "pending", adminId: "" }),
      );
      expect(read.message).toBe(
        `A bug cannot go from "${stored}" to "pending".`,
      );

      const res = await change(id, "closed", "Back in the list.");

      expect(res.errorCode).toBeUndefined();
      expect(res.data?.status).toBe("closed");
      expect(res.data?.statusValid).toBe(true);
      expect(await statusOf(id)).toBe("closed");
      expect(await historyOf(id)).toEqual([
        { action: "closed", comment: "Back in the list." },
      ]);
      expect(await notesOf(id)).toEqual([
        {
          body: '[Audit] The stored status "Fixed\\nby hand" was outside the list; it was set to "closed".',
          kind: "audit",
        },
      ]);
      // The refused change stops before the journal, as for any status
      expect(await journalOf(id)).toEqual([
        {
          outcome: "success",
          before: { status: stored },
          after: { status: "closed" },
        },
      ]);
      expect(issues.closeIssue).toHaveBeenCalledWith(REPO, 301, "token");
    });

    it.each(["pending", "rejected", "purged", "Done"])(
      "refuses %s and writes nothing",
      async (to) => {
        const id = await newBug("Fixed", null);

        const res = await change(id, to);

        expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
        expect(await statusOf(id)).toBe("Fixed");
        expect(await historyOf(id)).toEqual([]);
        expect(await notesOf(id)).toEqual([]);
      },
    );

    it("opens no issue for a bug that has none", async () => {
      const id = await newBug("Fixed", null);
      issues.createIssue.mockClear();

      const res = await change(id, "open");

      expect(res.errorCode).toBeUndefined();
      expect(await statusOf(id)).toBe("open");
      expect(issues.createIssue).not.toHaveBeenCalled();
    });

    it("refuses the change when the stored status changed since it was read", async () => {
      const id = await newBug("Fixed", 302);
      // Another administrator sets the status right after it was read
      afterRead = async () => {
        afterRead = undefined;
        await setup.query(
          `UPDATE "${SCHEMA}".bugs SET status = 'closed' WHERE id = :id`,
          { replacements: { id } },
        );
      };

      const res = await change(id, "open");

      expect(res.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(await statusOf(id)).toBe("closed");
      expect(await notesOf(id)).toEqual([]);
    });
  },
);
