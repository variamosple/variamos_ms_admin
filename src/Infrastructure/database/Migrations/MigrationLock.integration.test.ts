import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withMigrationLock } from "./Migrator.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!url)("Lock of the migrations (EV-148, INF-11)", () => {
  let first: Sequelize;
  let second: Sequelize;

  beforeAll(() => {
    first = new Sequelize(url as string, { logging: false });
    second = new Sequelize(url as string, { logging: false });
  });

  afterAll(async () => {
    await first?.close();
    await second?.close();
  });

  it("makes a second instance wait for the first, schema by schema", async () => {
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const running = withMigrationLock(first, "lock_a", async () => {
      order.push("first starts");
      await held;
      order.push("first ends");
    });
    await expect.poll(() => order).toEqual(["first starts"]);
    const waiting = withMigrationLock(
      second,
      "lock_a",
      () => {
        order.push("second runs");
        return Promise.resolve();
      },
      20,
    );
    // Another schema has a lock of its own
    await withMigrationLock(second, "lock_b", () => {
      order.push("other schema runs");
      return Promise.resolve();
    });
    release();
    await Promise.all([running, waiting]);

    expect(order).toEqual([
      "first starts",
      "other schema runs",
      "first ends",
      "second runs",
    ]);
  });

  it("gives the lock back when the run fails", async () => {
    await expect(
      withMigrationLock(first, "lock_c", () =>
        Promise.reject(new Error("broken migration")),
      ),
    ).rejects.toThrow("broken migration");

    await expect(
      withMigrationLock(second, "lock_c", () => Promise.resolve("taken")),
    ).resolves.toBe("taken");
  });

  it("holds a session advisory lock without leaving an idle-in-transaction session", async () => {
    let lockState: string | undefined;

    await withMigrationLock(first, "lock_d", async () => {
      const [row] = await second.query<{ state: string }>(
        `SELECT a.state
           FROM pg_locks l
           JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory'
            AND l.granted
            AND l.classid = 148039
            AND l.objid = hashtext('lock_d')`,
        { type: QueryTypes.SELECT },
      );
      lockState = row?.state;
    });

    expect(lockState).toBe("idle");
  });
});
