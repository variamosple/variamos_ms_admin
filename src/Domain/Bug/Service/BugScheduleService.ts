import {
  BUG_SCHEDULE_BOUNDS,
  BUG_SYNC_INTERVAL_KEY,
  bugSyncIntervalMsOf,
  isAcceptedRejectedBugRetention,
  REJECTED_BUG_RETENTION_KEY,
} from "#src/Domain/Bug/Entity/BugSchedule.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

export interface IBugScheduleProvider {
  getSyncIntervalMs(): Promise<number>;
  /** Rejects when the key is there but cannot be read or is out of bounds. */
  getRejectedRetentionDays(): Promise<number>;
}

/**
 * Reads the bugs.* schedule keys at each use (EV-18).
 *
 * - Synchronization: a key that cannot be read, or a value out of bounds,
 *   gives the default, 15 minutes. A wrong interval deletes nothing.
 * - Retention of rejected bugs: only a missing key gives the default,
 *   7 days. The purge deletes the attachments for good: a failed read, or
 *   a value out of bounds written in the database, rejects, so that the
 *   pass fails and is counted instead of purging with a guessed retention
 *   (MET-14).
 */
export class BugScheduleService implements IBugScheduleProvider {
  public constructor(
    private readonly configurationRepository: Pick<
      IConfigurationRepository,
      "queryByKey"
    >,
  ) {}

  private async read(key: string): Promise<unknown> {
    try {
      const response = await this.configurationRepository.queryByKey(
        new RequestModel<string>("readBugSchedule", key),
      );
      return response.errorCode ? undefined : response.data?.value;
    } catch {
      // The repository logs its own failures; the default applies
      return undefined;
    }
  }

  public async getSyncIntervalMs(): Promise<number> {
    return bugSyncIntervalMsOf(await this.read(BUG_SYNC_INTERVAL_KEY));
  }

  public async getRejectedRetentionDays(): Promise<number> {
    // A thrown error of the repository goes up as it is
    const response = await this.configurationRepository.queryByKey(
      new RequestModel<string>("readBugSchedule", REJECTED_BUG_RETENTION_KEY),
    );
    if (response.errorCode === DomainErrorCodes.ENTITY_NOT_FOUND) {
      return BUG_SCHEDULE_BOUNDS.rejectedRetentionDays.default;
    }
    if (response.errorCode) {
      throw new Error(
        `${REJECTED_BUG_RETENTION_KEY} not read (${response.errorCode}): no purge`,
      );
    }
    const value: unknown = response.data?.value;
    if (!isAcceptedRejectedBugRetention(value)) {
      const { min, max } = BUG_SCHEDULE_BOUNDS.rejectedRetentionDays;
      throw new Error(
        `${REJECTED_BUG_RETENTION_KEY} is not a whole number of days from ${min.toString()} to ${max.toString()}: no purge`,
      );
    }
    return value;
  }
}
