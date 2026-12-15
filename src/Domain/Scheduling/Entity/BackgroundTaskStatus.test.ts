import {
  type BackgroundTaskStatus,
  summaryOf,
} from "./BackgroundTaskStatus.js";

const task = (
  name: string,
  consecutiveFailures: number,
  stuck: boolean,
): BackgroundTaskStatus => ({
  name,
  intervalMs: 60_000,
  running: stuck,
  runningSince: null,
  stuck,
  lastRunAt: null,
  lastSuccessAt: null,
  lastFailureAt: null,
  consecutiveFailures,
});

describe("summaryOf (ADM-N34, TST-BACK-07)", () => {
  it("counts the tasks, those failing in a row and those stuck", () => {
    expect(
      summaryOf([
        task("sync", 0, false),
        task("purge", 1, false),
        task("backup", 3, true),
        task("health", 0, true),
      ]),
    ).toEqual({ count: 4, failing: 2, stuck: 2 });
  });

  it("counts a task that never failed as healthy", () => {
    expect(summaryOf([task("sync", 0, false)])).toEqual({
      count: 1,
      failing: 0,
      stuck: 0,
    });
  });

  it("gives zeros without any task", () => {
    expect(summaryOf([])).toEqual({ count: 0, failing: 0, stuck: 0 });
  });
});
