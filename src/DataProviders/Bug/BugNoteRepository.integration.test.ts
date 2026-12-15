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
import type { BugNoteKind } from "#src/Domain/Bug/Entity/BugNote.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { BugNoteRepositoryImpl } from "./BugNoteRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_bug_note_repository";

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
 * The notes written on bugs on PostgreSQL (EV-94 V3c, TST-BACK-03): their
 * author, their kind and their order.
 */
describe.skipIf(!url)("BugNoteRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let notes: BugNoteRepositoryImpl;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const insertBug = async () => {
    const [row] = await select<{ id: string }>(
      `INSERT INTO "${SCHEMA}".bugs (title, description, status)
       VALUES ('Crash on save', 'The model is lost', 'pending') RETURNING id`,
    );
    if (!row) throw new Error("bug not inserted");
    return row.id;
  };

  const write = (
    bugId: string,
    body: string,
    authorId?: string,
    kind: BugNoteKind = "comment",
  ) =>
    notes.createNote(new RequestModel("tx", { bugId, body, authorId, kind }));

  const read = async (bugId: string) =>
    (await notes.queryNotes(new RequestModel("tx", bugId))).data;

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
    const { BugNoteRepositoryImpl } = await import("./BugNoteRepository.js");
    notes = new BugNoteRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}".bugs, "${SCHEMA}"."user" CASCADE;
       INSERT INTO "${SCHEMA}"."user" (id, "user", name, email)
         VALUES ('u-ana', 'ana', 'Ana', 'ana@uni.edu'),
                ('u-zoe', 'zoe', 'Zoe', 'zoe@uni.edu');`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a note", () => {
    it("is written with its author named, and read back as written", async () => {
      const bug = await insertBug();

      const written = await write(bug, "Seen on Firefox too", "u-ana");

      expect(written.errorCode).toBeUndefined();
      expect(written.data).toMatchObject({
        bugId: bug,
        body: "Seen on Firefox too",
        authorId: "u-ana",
        author: { name: "Ana" },
        kind: "comment",
      });
      expect(await read(bug)).toEqual([written.data]);
    });

    it("of an unknown author is kept without one, as the system's", async () => {
      const bug = await insertBug();

      const written = await write(bug, "Imported", "u-ghost");
      const stored = await select<{ author_id: string | null }>(
        `SELECT author_id FROM "${SCHEMA}".bug_notes`,
      );

      expect(written.errorCode).toBeUndefined();
      expect(written.data).toMatchObject({
        authorId: "",
        author: { name: "System" },
      });
      expect(stored).toEqual([{ author_id: null }]);
    });

    it("keeps its kind: an audit trace is told from a comment", async () => {
      const bug = await insertBug();

      await write(bug, "[Audit] Status changed", undefined, "audit");
      await write(bug, "Thanks", "u-zoe");

      expect((await read(bug))?.map(({ kind }) => kind)).toEqual([
        "audit",
        "comment",
      ]);
    });

    it("on an unknown bug is refused as not found", async () => {
      const response = await write(UNKNOWN_BUG, "Lost", "u-ana");

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });

    it("of an account deleted later stays, without its author", async () => {
      const bug = await insertBug();
      await write(bug, "Seen on Firefox too", "u-zoe");

      await setup.query(`DELETE FROM "${SCHEMA}"."user" WHERE id = 'u-zoe'`);

      expect(await read(bug)).toMatchObject([
        {
          body: "Seen on Firefox too",
          authorId: "",
          author: { name: "System" },
        },
      ]);
    });
  });

  describe("the notes of a bug", () => {
    it("are its own, oldest first, and notes written at the same time in their order of writing", async () => {
      const bug = await insertBug();
      const other = await insertBug();
      // Written at the same time, stored in the other order of their ids
      await setup.query(
        `INSERT INTO "${SCHEMA}".bug_notes (id, bug_id, body, created_at)
         VALUES (5, :bug, 'third', '2026-12-02T00:00:00Z'),
                (4, :bug, 'second', '2026-12-02T00:00:00Z'),
                (3, :bug, 'first', '2026-12-01T00:00:00Z'),
                (6, :other, 'elsewhere', '2026-12-01T12:00:00Z')`,
        { replacements: { bug, other } },
      );

      expect((await read(bug))?.map(({ body }) => body)).toEqual([
        "first",
        "second",
        "third",
      ]);
    });

    it("are none for a bug without any, and asked for without an id is refused", async () => {
      const bug = await insertBug();

      const noId = await notes.queryNotes(new RequestModel("tx", ""));

      expect(await read(bug)).toEqual([]);
      expect(noId.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("go with their bug", async () => {
      const bug = await insertBug();
      await write(bug, "Seen on Firefox too", "u-ana");

      await setup.query(`DELETE FROM "${SCHEMA}".bugs WHERE id = :bug`, {
        replacements: { bug },
      });

      expect(
        (
          await select<{ n: number }>(
            `SELECT count(*)::int AS n FROM "${SCHEMA}".bug_notes`,
          )
        )[0]?.n,
      ).toBe(0);
    });
  });
});
