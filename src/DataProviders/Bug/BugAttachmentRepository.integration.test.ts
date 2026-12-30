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
import {
  BugAttachmentUseCase,
  MAX_ATTACHMENTS_PER_BUG,
} from "#src/Domain/Bug/UseCase/BugAttachmentUseCase.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { BugAttachmentRepositoryImpl } from "./BugAttachmentRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_attachment_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const UNKNOWN_BUG = "00000000-0000-4000-8000-000000000000";

// The signature of a PNG file, enough for the type detection
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The files attached to bugs on PostgreSQL (EV-94 V3c, TST-BACK-03): their
 * rows, their bug, and the limits of the use case read from the stored bug.
 */
describe.skipIf(!url)("BugAttachmentRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let attachments: BugAttachmentRepositoryImpl;
  let useCase: BugAttachmentUseCase;
  let saved = 0;
  const deletedFiles: string[] = [];

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const insertBug = async (status = "pending") => {
    const [row] = await select<{ id: string }>(
      `INSERT INTO "${SCHEMA}".bugs (title, description, status)
       VALUES ('Crash on save', 'The model is lost', :status) RETURNING id`,
      { status },
    );
    if (!row) throw new Error("bug not inserted");
    return row.id;
  };

  const attach = (bugId: string, filePath = "/uploads/a.png") =>
    attachments.createAttachment(
      new RequestModel("tx", {
        filePath,
        fileType: "image/png",
        bugId,
        maxPerBug: MAX_ATTACHMENTS_PER_BUG,
      }),
    );

  const pathsOf = async (bugId: string) =>
    (
      await select<{ file_path: string }>(
        `SELECT file_path FROM "${SCHEMA}".bug_attachments
          WHERE bug_id = :bugId ORDER BY id`,
        { bugId },
      )
    ).map(({ file_path }) => file_path);

  const upload = (bugId: string) =>
    useCase.addAttachment(
      new RequestModel("tx", {
        bugId,
        file: { content: PNG, originalName: "screen.png" },
      }),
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
    const { BugAttachmentRepositoryImpl } = await import(
      "./BugAttachmentRepository.js"
    );
    const { BugNoteRepositoryImpl } = await import("./BugNoteRepository.js");
    const { BugQueryRepositoryImpl } = await import("./BugQueryRepository.js");
    attachments = new BugAttachmentRepositoryImpl();
    useCase = new BugAttachmentUseCase(
      {
        attachments,
        notes: new BugNoteRepositoryImpl(),
        queries: new BugQueryRepositoryImpl(),
      },
      {
        saveFile: async () => {
          saved += 1;
          return `/uploads/${saved}.png`;
        },
        deleteFile: async (filePath) => {
          deletedFiles.push(filePath);
        },
      },
      { info: vi.fn(), warn: vi.fn(), err: vi.fn() },
      { record: async () => {} },
    );
  });

  beforeEach(async () => {
    saved = 0;
    deletedFiles.length = 0;
    await setup.query(`TRUNCATE "${SCHEMA}".bugs CASCADE`);
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("an attachment", () => {
    it("is written for its bug with an id chosen by the database, and read back", async () => {
      const bug = await insertBug();

      const first = await attach(bug, "/uploads/a.png");
      const second = await attach(bug, "/uploads/b.png");
      const read = await attachments.findAttachmentById(
        new RequestModel("tx", String(second.data?.id)),
      );

      expect(first.data).toMatchObject({
        filePath: "/uploads/a.png",
        fileType: "image/png",
        bugId: bug,
      });
      expect(second.data?.id).toBeGreaterThan(first.data?.id ?? 0);
      expect(read.data).toEqual(second.data);
    });

    it("for an unknown bug is refused as not found, and nothing is written", async () => {
      const response = await attach(UNKNOWN_BUG);

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(
        (
          await select<{ n: number }>(
            `SELECT count(*)::int AS n FROM "${SCHEMA}".bug_attachments`,
          )
        )[0]?.n,
      ).toBe(0);
    });

    it("unknown is null, and asked for without an id is refused", async () => {
      const missing = await attachments.findAttachmentById(
        new RequestModel("tx", "999"),
      );
      const noId = await attachments.findAttachmentById(
        new RequestModel("tx", ""),
      );

      expect(missing.errorCode).toBeUndefined();
      expect(missing.data).toBeNull();
      expect(noId.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("changes its path alone, as the purge does", async () => {
      const bug = await insertBug();
      const kept = await attach(bug, "/uploads/a.png");
      const purged = await attach(bug, "/uploads/b.png");

      await attachments.updateAttachmentPath(
        new RequestModel("tx", {
          id: purged.data?.id ?? 0,
          filePath: "/purged",
        }),
      );

      expect(await pathsOf(bug)).toEqual(["/uploads/a.png", "/purged"]);
      expect(kept.data?.filePath).toBe("/uploads/a.png");
    });

    it("joins the active changeStatus transaction and rolls back on failure", async () => {
      const { BugRepositoryImpl } = await import("./BugRepository.js");
      const bugs = new BugRepositoryImpl();
      const bug = await insertBug("rejected");
      const attached = await attach(bug, "/uploads/rollback.png");

      const result = await bugs.changeStatus(
        new RequestModel("tx", { id: bug, from: "rejected" }),
        async () => {
          await attachments.updateAttachmentPath(
            new RequestModel("tx", {
              id: attached.data?.id ?? 0,
              filePath: "/purged",
            }),
          );
          throw new Error("simulated transaction failure");
        },
      );

      expect(result.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      // Because updateAttachmentPath joined the ambient transaction, the
      // rolled-back transaction leaves the attachment path intact.
      expect(await pathsOf(bug)).toEqual(["/uploads/rollback.png"]);
    });

    it("is deleted alone", async () => {
      const bug = await insertBug();
      await attach(bug, "/uploads/a.png");
      const gone = await attach(bug, "/uploads/b.png");

      const response = await attachments.deleteAttachment(
        new RequestModel("tx", String(gone.data?.id)),
      );

      expect(response.errorCode).toBeUndefined();
      expect(await pathsOf(bug)).toEqual(["/uploads/a.png"]);
    });

    it("goes with its bug", async () => {
      const bug = await insertBug();
      const other = await insertBug();
      await attach(bug);
      await attach(other, "/uploads/b.png");

      await setup.query(`DELETE FROM "${SCHEMA}".bugs WHERE id = :bug`, {
        replacements: { bug },
      });

      expect(await pathsOf(bug)).toEqual([]);
      expect(await pathsOf(other)).toEqual(["/uploads/b.png"]);
    });
  });

  describe("the limits, read from the stored bug", () => {
    it(`accept ${MAX_ATTACHMENTS_PER_BUG} files on a bug, then refuse the next and keep no file of it`, async () => {
      const bug = await insertBug();
      for (let i = 0; i < MAX_ATTACHMENTS_PER_BUG - 1; i++) {
        await attach(bug, `/uploads/old-${i}.png`);
      }

      const last = await upload(bug);
      const refused = await upload(bug);

      expect(last.errorCode).toBeUndefined();
      expect(refused.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(await pathsOf(bug)).toHaveLength(MAX_ATTACHMENTS_PER_BUG);
      expect(saved).toBe(1);
    });

    it("let one of two files sent at once on a bug with 9 pass, and remove the other's file", async () => {
      const bug = await insertBug();
      for (let i = 0; i < MAX_ATTACHMENTS_PER_BUG - 1; i++) {
        await attach(bug, `/uploads/old-${i}.png`);
      }

      const answers = await Promise.all([upload(bug), upload(bug)]);

      expect(answers.filter((a) => a.errorCode === undefined)).toHaveLength(1);
      expect(answers.map((a) => a.errorCode)).toContain(
        DomainErrorCodes.INVALID_INPUT,
      );
      expect(await pathsOf(bug)).toHaveLength(MAX_ATTACHMENTS_PER_BUG);
      // Both files were stored before the count: the refused one is removed
      expect(saved).toBe(2);
      expect(deletedFiles).toHaveLength(1);
      expect(await pathsOf(bug)).not.toContain(deletedFiles[0]);
    });

    it("are counted by the repository under the lock of the bug", async () => {
      const bug = await insertBug();
      const other = await insertBug();
      for (let i = 0; i < MAX_ATTACHMENTS_PER_BUG - 2; i++) {
        await attach(bug, `/uploads/old-${i}.png`);
      }

      const answers = await Promise.all(
        ["a", "b", "c", "d"].map((n) => attach(bug, `/uploads/${n}.png`)),
      );
      const elsewhere = await attach(other, "/uploads/other.png");

      expect(answers.filter((a) => a.errorCode === undefined)).toHaveLength(2);
      expect(
        answers.filter((a) => a.errorCode === DomainErrorCodes.INVALID_INPUT),
      ).toHaveLength(2);
      expect(await pathsOf(bug)).toHaveLength(MAX_ATTACHMENTS_PER_BUG);
      // The files of one bug do not count for another
      expect(elsewhere.errorCode).toBeUndefined();
    });

    it("refuse a file on a rejected bug", async () => {
      const bug = await insertBug("rejected");

      const response = await upload(bug);

      expect(response.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(await pathsOf(bug)).toEqual([]);
    });

    it("answer not found for an unknown bug, before any file is stored", async () => {
      const response = await upload(UNKNOWN_BUG);

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(saved).toBe(0);
    });

    it("delete the row with its file, and a purged row without a file", async () => {
      const bug = await insertBug();
      const stored = await upload(bug);
      const purged = await attach(bug, "/purged");

      const first = await useCase.deleteAttachment(
        new RequestModel("tx", String(stored.data?.id)),
      );
      const second = await useCase.deleteAttachment(
        new RequestModel("tx", String(purged.data?.id)),
      );
      const again = await useCase.deleteAttachment(
        new RequestModel("tx", String(stored.data?.id)),
      );

      expect([first.errorCode, second.errorCode]).toEqual([
        undefined,
        undefined,
      ]);
      expect(again.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(deletedFiles).toEqual(["/uploads/1.png"]);
      expect(await pathsOf(bug)).toEqual([]);
    });
  });
});
