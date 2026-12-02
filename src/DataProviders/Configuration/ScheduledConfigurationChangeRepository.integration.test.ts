import { randomUUID } from "node:crypto";
import { QueryTypes, Sequelize } from "sequelize";
import logger from "#src/common/logger.js";
import type { ConfigurationValue } from "#src/Domain/Configuration/Entity/Configuration.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { ActivityJournalRepositoryImpl } from "../Activity/ActivityJournalRepository.js";
import { transactionOf } from "../transactionOf.js";
import { ScheduledConfigurationChangeRepositoryImpl } from "./ScheduledConfigurationChangeRepository.js";

// Needs a disposable PostgreSQL, as the migration tests do:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_scheduled_changes";

const LATER = new Date("2030-01-01T10:00:00Z");
const BASE = new Date("2026-11-01T08:00:00.123Z");

describe.skipIf(!url)(
  "ScheduledConfigurationChangeRepositoryImpl on PostgreSQL (EV-115 lot B)",
  () => {
    let sequelize: Sequelize;
    let changes: ScheduledConfigurationChangeRepositoryImpl;

    const plan = (
      key: string,
      dueAt = LATER,
      newValue: ConfigurationValue = 12,
    ) =>
      changes.create({
        key,
        previousValue: 8,
        newValue,
        baseUpdatedAt: BASE,
        dueAt,
        createdBy: "admin-1",
      });

    beforeAll(async () => {
      sequelize = new Sequelize(url as string, {
        logging: false,
        pool: { max: 5 },
      });
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
      await sequelize.query(
        `CREATE TABLE "${SCHEMA}"."user" ("id" text PRIMARY KEY)`,
      );
      const migrations = new Sequelize(url as string, { logging: false });
      await runMigrations(migrations, SCHEMA);
      await migrations.close();
      await sequelize.query(
        `INSERT INTO "${SCHEMA}"."configurations"
           ("key", "value", "type", "category", "target_services", "created_at", "updated_at")
         VALUES ('test.a', '8', 'number', 'security', '{all}', now(), now()),
                ('test.b', '8', 'number', 'security', '{all}', now(), now())`,
      );
      changes = new ScheduledConfigurationChangeRepositoryImpl(
        sequelize,
        SCHEMA,
      );
    });

    beforeEach(async () => {
      await sequelize.query(
        `DELETE FROM "${SCHEMA}"."scheduled_configuration_changes"`,
      );
    });

    afterAll(async () => {
      await sequelize?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await sequelize?.close();
    });

    it("keeps the values, the dates and the author of a planned change", async () => {
      const created = await plan("test.a", LATER, true);

      expect(created).toEqual(
        expect.objectContaining({
          key: "test.a",
          previousValue: 8,
          newValue: true,
          baseUpdatedAt: BASE,
          dueAt: LATER,
          status: "scheduled",
          reason: null,
          createdBy: "admin-1",
          updatedBy: null,
          resolvedAt: null,
        }),
      );
      expect(await changes.findById(created?.id as number)).toEqual(created);
      expect(await changes.findById(999_999)).toBeNull();
    });

    it("plans one change per setting at a time", async () => {
      expect(await plan("test.a")).not.toBeNull();
      expect(await plan("test.a")).toBeNull();
      expect(await plan("test.b")).not.toBeNull();
    });

    it("edits and cancels a planned change only", async () => {
      const created = await plan("test.a");
      const id = created?.id as number;
      const moved = new Date("2030-02-01T10:00:00Z");

      const edited = await changes.reschedule(id, {
        previousValue: 9,
        newValue: 14,
        baseUpdatedAt: null,
        dueAt: moved,
        updatedBy: "admin-2",
      });
      expect(edited).toEqual(
        expect.objectContaining({
          previousValue: 9,
          newValue: 14,
          dueAt: moved,
          updatedBy: "admin-2",
          status: "scheduled",
        }),
      );

      const cancelled = await changes.cancel(id, "admin-3");
      expect(cancelled).toEqual(
        expect.objectContaining({ status: "cancelled", updatedBy: "admin-3" }),
      );
      expect(cancelled?.resolvedAt).toBeInstanceOf(Date);
      expect(await changes.cancel(id, "admin-3")).toBeNull();
      expect(
        await changes.reschedule(id, {
          previousValue: 9,
          newValue: 15,
          baseUpdatedAt: null,
          dueAt: moved,
          updatedBy: "admin-2",
        }),
      ).toBeNull();
      // Cancelled, the setting may be planned again
      expect(await plan("test.a")).not.toBeNull();
    });

    it("lists the planned changes first, then those resolved since the date", async () => {
      const old = await plan("test.a");
      await changes.cancel(old?.id as number, "admin");
      await sequelize.query(
        `UPDATE "${SCHEMA}"."scheduled_configuration_changes"
            SET "resolved_at" = now() - interval '40 days'`,
      );
      const recent = await plan("test.a");
      await changes.cancel(recent?.id as number, "admin");
      const planned = await plan("test.b");

      const listed = await changes.list(
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      );

      expect(listed.map((c) => c.id)).toEqual([planned?.id, recent?.id]);
    });

    it("resolves each due change once, even with two passes at the same time", async () => {
      const past = new Date(Date.now() - 60_000);
      const a = await plan("test.a", past);
      const b = await plan("test.b", past);
      const seen: number[] = [];
      const resolve = async (change: { id: number }) => {
        seen.push(change.id);
        await new Promise((done) => {
          setTimeout(done, 50);
        });
        return { status: "applied" as const, reason: null };
      };

      const [first, second] = await Promise.all([
        changes.resolveDue(new Date(), resolve),
        changes.resolveDue(new Date(), resolve),
      ]);

      expect(first + second).toBe(2);
      const byId = (x?: number, y?: number) => Number(x) - Number(y);
      expect(seen.sort(byId)).toEqual([a?.id, b?.id].sort(byId));
      expect(await changes.findById(a?.id as number)).toEqual(
        expect.objectContaining({ status: "applied", reason: null }),
      );
    });

    it("leaves a change not yet due, and keeps a change whose resolution failed", async () => {
      await plan("test.a");
      const due = await plan("test.b", new Date(Date.now() - 60_000));
      const err = vi.spyOn(logger, "err").mockImplementation(() => {});

      expect(
        await changes.resolveDue(new Date(), async () => {
          throw new Error("database down");
        }),
      ).toBe(0);
      expect((await changes.findById(due?.id as number))?.status).toBe(
        "scheduled",
      );
      expect(err).toHaveBeenCalledWith(
        `[SCHEDULED CHANGE] Change ${due?.id} not resolved, retried at the next pass: Error`,
      );
      err.mockRestore();

      expect(
        await changes.resolveDue(new Date(), async () => ({
          status: "conflict",
          reason: "changed by hand",
        })),
      ).toBe(1);
      expect(await changes.findById(due?.id as number)).toEqual(
        expect.objectContaining({
          status: "conflict",
          reason: "changed by hand",
        }),
      );
    });

    it("resolves the other due changes when one fails (MET-18)", async () => {
      const first = await plan("test.a", new Date(Date.now() - 120_000));
      const second = await plan("test.b", new Date(Date.now() - 60_000));
      const tried: number[] = [];
      vi.spyOn(logger, "err").mockImplementation(() => {});

      const resolved = await changes.resolveDue(new Date(), async (change) => {
        tried.push(change.id);
        if (change.id === first?.id) throw new Error("transient");
        return { status: "applied", reason: null };
      });

      expect(resolved).toBe(1);
      expect(tried).toEqual([first?.id, second?.id]);
      expect((await changes.findById(first?.id as number))?.status).toBe(
        "scheduled",
      );
      expect((await changes.findById(second?.id as number))?.status).toBe(
        "applied",
      );
      vi.restoreAllMocks();
    });

    describe("what the resolution writes in its scope (INF-06)", () => {
      const storedValue = async (key: string) =>
        (
          await sequelize.query<{ value: number }>(
            `SELECT "value" FROM "${SCHEMA}"."configurations" WHERE "key" = :key`,
            { replacements: { key }, type: QueryTypes.SELECT },
          )
        )[0]?.value;
      // The journal is append-only: each test counts its own lines
      let token: string;
      const journalLines = async () =>
        (
          await sequelize.query<{ count: string }>(
            `SELECT count(*) AS "count" FROM "${SCHEMA}"."admin_activity_logs"
              WHERE "transaction_id" = :token`,
            { replacements: { token }, type: QueryTypes.SELECT },
          )
        )[0]?.count;
      const entryOf = () => ({
        actorId: null,
        action: "test.resolve",
        entityType: "scheduled_configuration_change",
        entityId: "1",
        outcome: "success" as const,
        errorCode: null,
        before: null,
        after: null,
        transactionId: token,
      });

      beforeEach(async () => {
        token = randomUUID();
        await sequelize.query(
          `UPDATE "${SCHEMA}"."configurations" SET "value" = '8'`,
        );
      });

      it("commits the value, the journal and the outcome together, then runs the tasks", async () => {
        const due = await plan("test.a", new Date(Date.now() - 60_000));
        const journal = new ActivityJournalRepositoryImpl(sequelize, SCHEMA);
        const told: string[] = [];

        await changes.resolveDue(new Date(), async (_change, scope) => {
          await sequelize.query(
            `UPDATE "${SCHEMA}"."configurations" SET "value" = '12' WHERE "key" = 'test.a'`,
            { transaction: transactionOf(scope) },
          );
          await journal.record(entryOf(), scope);
          scope.afterCommit(async () => {
            told.push(String(await storedValue("test.a")));
          });
          return { status: "applied", reason: null };
        });

        expect(await storedValue("test.a")).toBe(12);
        expect(await journalLines()).toBe("1");
        expect((await changes.findById(due?.id as number))?.status).toBe(
          "applied",
        );
        // The task saw the committed value
        expect(told).toEqual(["12"]);
      });

      it("undoes the value and the journal when the resolution fails, and runs no task", async () => {
        await plan("test.a", new Date(Date.now() - 60_000));
        const journal = new ActivityJournalRepositoryImpl(sequelize, SCHEMA);
        const told: string[] = [];
        vi.spyOn(logger, "err").mockImplementation(() => {});

        await changes.resolveDue(new Date(), async (_change, scope) => {
          await sequelize.query(
            `UPDATE "${SCHEMA}"."configurations" SET "value" = '12' WHERE "key" = 'test.a'`,
            { transaction: transactionOf(scope) },
          );
          await journal.record(entryOf(), scope);
          scope.afterCommit(() => {
            told.push("told");
          });
          throw new Error("the outcome cannot be written");
        });

        expect(await storedValue("test.a")).toBe(8);
        expect(await journalLines()).toBe("0");
        expect(told).toEqual([]);
        vi.restoreAllMocks();
      });

      it("keeps the value when the journal fails, and a failed task fails nothing", async () => {
        const due = await plan("test.a", new Date(Date.now() - 60_000));
        // A journal whose table does not exist: its insert fails
        const broken = new ActivityJournalRepositoryImpl(sequelize, "nowhere");
        const err = vi.spyOn(logger, "err").mockImplementation(() => {});

        const resolved = await changes.resolveDue(
          new Date(),
          async (_change, scope) => {
            await broken.record(entryOf(), scope);
            await sequelize.query(
              `UPDATE "${SCHEMA}"."configurations" SET "value" = '12' WHERE "key" = 'test.a'`,
              { transaction: transactionOf(scope) },
            );
            scope.afterCommit(() => {
              throw new Error("service down");
            });
            return { status: "applied", reason: null };
          },
        );

        expect(resolved).toBe(1);
        expect(await storedValue("test.a")).toBe(12);
        expect((await changes.findById(due?.id as number))?.status).toBe(
          "applied",
        );
        expect(err).toHaveBeenCalledWith(
          "[ACTIVITY] test.resolve on scheduled_configuration_change not recorded: SequelizeDatabaseError",
        );
        expect(err).toHaveBeenCalledWith(
          "[TRANSACTION] Task after commit failed: service down",
        );
        vi.restoreAllMocks();
      });
    });

    it("makes an edit wait while the change is being applied", async () => {
      const due = await plan("test.a", new Date(Date.now() - 60_000));
      let cancelled: unknown;
      await changes.resolveDue(new Date(), async () => {
        // Sent while the row is held: it waits, then finds it applied
        cancelled = changes.cancel(due?.id as number, "admin");
        await new Promise((done) => {
          setTimeout(done, 50);
        });
        return { status: "applied", reason: null };
      });

      expect(await cancelled).toBeNull();
      expect((await changes.findById(due?.id as number))?.status).toBe(
        "applied",
      );
    });
  },
);
