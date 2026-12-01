import { KeyedLock } from "./KeyedLock.js";

/** A promise and the function that settles it, to hold a work midway. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

describe("KeyedLock", () => {
  it("runs the works of one key one after the other", async () => {
    const lock = new KeyedLock();
    const held = gate();
    const order: string[] = [];

    const first = lock.run("k", async () => {
      order.push("first starts");
      await held.opened;
      order.push("first ends");
    });
    const second = lock.run("k", async () => {
      order.push("second");
    });
    await Promise.resolve();
    expect(order).toEqual(["first starts"]);

    held.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["first starts", "first ends", "second"]);
  });

  it("lets the works of other keys run meanwhile", async () => {
    const lock = new KeyedLock();
    const held = gate();
    const first = lock.run("a", () => held.opened);

    await expect(lock.run("b", async () => "b done")).resolves.toBe("b done");

    held.open();
    await first;
  });

  it("runs the next work after one that failed, and gives each its outcome", async () => {
    const lock = new KeyedLock();

    const failed = lock.run("k", async () => {
      throw new Error("GitHub down");
    });
    const next = lock.run("k", async () => 42);

    await expect(failed).rejects.toThrow("GitHub down");
    await expect(next).resolves.toBe(42);
  });

  it("keeps no key once its works are done", async () => {
    const lock = new KeyedLock();

    await Promise.all([
      lock.run("k", async () => 1),
      lock
        .run("k", async () => {
          throw new Error("no");
        })
        .catch(() => 0),
    ]);

    expect(lock.size).toBe(0);
  });
});
