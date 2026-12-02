import type { Configuration } from "#src/Domain/Configuration/Entity/Configuration.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { BugScheduleService } from "./BugScheduleService.js";

const MINUTE_MS = 60 * 1000;

const reading = (values: Record<string, unknown>) =>
  new BugScheduleService({
    queryByKey: async (request) =>
      new ResponseModel<Configuration>("t").withResponse({
        value: values[request.data as string],
      } as Configuration),
  });

describe("BugScheduleService", () => {
  it("reads the configured interval and retention", async () => {
    const schedule = reading({
      "bugs.sync_interval_minutes": 60,
      "bugs.rejected_retention_days": 30,
    });

    expect(await schedule.getSyncIntervalMs()).toBe(60 * MINUTE_MS);
    expect(await schedule.getRejectedRetentionDays()).toBe(30);
  });

  it("takes the defaults for a missing key", async () => {
    const missing = new BugScheduleService({
      queryByKey: async () =>
        new ResponseModel<Configuration>("t").withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "not found",
        ),
    });

    expect(await missing.getSyncIntervalMs()).toBe(15 * MINUTE_MS);
    expect(await missing.getRejectedRetentionDays()).toBe(7);
  });

  // The interval deletes nothing: a failed read gives the default
  it("takes the default interval for a failed read", async () => {
    const failing = new BugScheduleService({
      queryByKey: async () => {
        throw new Error("db down");
      },
    });
    const refused = new BugScheduleService({
      queryByKey: async () =>
        new ResponseModel<Configuration>("t").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "db down",
        ),
    });

    expect(await failing.getSyncIntervalMs()).toBe(15 * MINUTE_MS);
    expect(await refused.getSyncIntervalMs()).toBe(15 * MINUTE_MS);
  });

  // The purge deletes files: it never runs on a guessed retention (MET-14)
  describe("retention that the purge cannot trust", () => {
    it("rejects when the read fails", async () => {
      const failing = new BugScheduleService({
        queryByKey: async () => {
          throw new Error("db down");
        },
      });

      await expect(failing.getRejectedRetentionDays()).rejects.toThrow(
        "db down",
      );
    });

    it("rejects when the repository answers an error", async () => {
      const refused = new BugScheduleService({
        queryByKey: async () =>
          new ResponseModel<Configuration>("t").withError(
            DomainErrorCodes.SYSTEM_ERROR,
            "db down",
          ),
      });

      await expect(refused.getRejectedRetentionDays()).rejects.toThrow(
        `bugs.rejected_retention_days not read (${DomainErrorCodes.SYSTEM_ERROR}): no purge`,
      );
    });

    it.each([0, 366, 2.5, "30", null, undefined])(
      "rejects the stored value %j",
      async (value) => {
        const schedule = reading({ "bugs.rejected_retention_days": value });

        await expect(schedule.getRejectedRetentionDays()).rejects.toThrow(
          "bugs.rejected_retention_days is not a whole number of days from 1 to 365: no purge",
        );
      },
    );

    it.each([1, 365])("accepts the bound %i", async (days) => {
      const schedule = reading({ "bugs.rejected_retention_days": days });

      expect(await schedule.getRejectedRetentionDays()).toBe(days);
    });
  });
});
