import type { Sequelize } from "sequelize";
import type { IJournalPurge } from "#src/Domain/Activity/IJournalPurge.js";
import { rowCountOf } from "../queryResults.js";

/** A table of the administration and the rows it no longer needs. */
export interface ExpiryRule {
  // Name given in the logs of the purge
  readonly journal: string;
  readonly table: string;
  // Condition on the row, written here only: never built from a request
  readonly expired: string;
}

/**
 * Tables that grew without bound (EV-148, INF-18), purged with the journals
 * once a day. The retention follows that of the journals they sit next to.
 */
export const EXPIRY_RULES: readonly ExpiryRule[] = [
  // A link works for an hour; kept a month after its end, to answer a user
  // who asks what happened to a reset
  {
    journal: "password-reset-tokens",
    table: "password_reset_tokens",
    expired: `coalesce("used_at", "expires_at") < now() - interval '30 days'`,
  },
  // A browser the user trusted, past its end: it is asked the code again
  {
    journal: "trusted-devices",
    table: "user_mfa_trusted_device",
    expired: `"expires_at" < now()`,
  },
  // Start, stop and configuration of the services: as the activity journal
  {
    journal: "service-audit",
    table: "microservice_audit_logs",
    expired: `"created_at" < now() - interval '1 year'`,
  },
  // One row per service and day (UTC), the only history kept past the
  // purge of the checks; nothing reads it yet
  {
    journal: "service-daily-stats",
    table: "microservice_daily_stats",
    expired: `"stat_date" < current_date - interval '2 years'`,
  },
  // Guest secrets not used for 90 days are purged to bound table growth
  {
    journal: "guest-secrets",
    table: "guest_secret",
    expired: `"last_used_at" < now() - interval '90 days'`,
  },
];

/** Deletes the rows of one table that its rule says are expired. */
export class ExpiredRowsRepositoryImpl implements IJournalPurge {
  public readonly journal: string;

  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
    private readonly rule: ExpiryRule,
  ) {
    this.journal = rule.journal;
  }

  public async purgeExpired(): Promise<number> {
    const [, result] = await this.sequelize.query(
      `DELETE FROM "${this.schema}"."${this.rule.table}"
        WHERE ${this.rule.expired}`,
    );
    return rowCountOf(result);
  }
}
