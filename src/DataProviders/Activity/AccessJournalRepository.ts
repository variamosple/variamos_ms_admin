import { QueryTypes, type Sequelize } from "sequelize";
import logger from "#src/common/logger.js";
import type {
  AccessEntry,
  KnownAccount,
} from "#src/Domain/Activity/AccessEntry.js";
import type { IAccessJournal } from "#src/Domain/Activity/IAccessJournal.js";
import type { IJournalPurge } from "#src/Domain/Activity/IJournalPurge.js";
import type { IAddressHistory } from "#src/Domain/Activity/NewDeviceAlerts.js";
import { errorName } from "#src/Domain/Core/Error/errorMessage.js";
import { accountRefusalOf } from "#src/Domain/User/Entity/AccountAccess.js";
import { Email } from "#src/Domain/User/Entity/Email.js";
import { rowCountOf } from "../queryResults.js";

// Same value as the trigger of migration 0006
const RETENTION = "6 months";

/**
 * Table `admin_access_logs` (migration 0006), append-only. A failed write
 * is logged and never fails the request.
 */
export class AccessJournalRepositoryImpl
  implements IAccessJournal, IAddressHistory, IJournalPurge
{
  public readonly journal = "access";

  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
  ) {}

  public async record(entry: AccessEntry): Promise<void> {
    try {
      await this.sequelize.query(
        `INSERT INTO "${this.schema}"."admin_access_logs"
           ("event", "outcome", "reason", "user_id", "ip", "method", "path",
            "status_code")
         VALUES (:event, :outcome, :reason, :userId, :ip, :method, :path,
            :statusCode)`,
        {
          // Listed one by one: the device of the entry is never written
          replacements: {
            event: entry.event,
            outcome: entry.outcome,
            reason: entry.reason,
            userId: entry.userId,
            ip: entry.ip?.slice(0, 64) ?? null,
            method: entry.method,
            path: entry.path?.slice(0, 255) ?? null,
            statusCode: entry.statusCode,
          },
        },
      );
    } catch (error) {
      // The name only: a driver message may quote the values
      logger.err(`[ACCESS] ${entry.event} not recorded: ${errorName(error)}`);
    }
  }

  public async accountByEmail(email: string): Promise<KnownAccount | null> {
    try {
      const [row] = await this.sequelize.query<{
        id: string;
        is_enabled: boolean;
        is_deleted: boolean;
      }>(
        `SELECT "id", "is_enabled", "is_deleted" FROM "${this.schema}"."user"
          WHERE lower("email") = :email
          ORDER BY "is_deleted", "created_at" LIMIT 1`,
        // As the unique index reads it; a living account before a deleted one
        {
          replacements: { email: Email.clean(email) },
          type: QueryTypes.SELECT,
        },
      );
      return row
        ? {
            id: row.id,
            active:
              accountRefusalOf({
                isEnabled: row.is_enabled,
                isDeleted: row.is_deleted,
              }) === null,
          }
        : null;
    } catch (error) {
      logger.err(`[ACCESS] account lookup failed: ${errorName(error)}`);
      return null;
    }
  }

  /**
   * Completed sign-ins of the account from the address since that date: a
   * correct password still waiting for the second factor does not count.
   */
  public async completedSignInsFrom(
    userId: string,
    ip: string,
    since: Date,
  ): Promise<number> {
    const [row] = await this.sequelize.query<{ count: number }>(
      `SELECT count(*)::int AS "count"
         FROM "${this.schema}"."admin_access_logs"
        WHERE "user_id" = :userId AND "ip" = :ip
          AND "event" IN ('sign-in', 'sign-in.mfa', 'sign-in.google')
          AND "outcome" = 'success'
          AND "reason" IS DISTINCT FROM 'mfa_required'
          AND "occurred_at" >= :since`,
      {
        replacements: { userId, ip: ip.slice(0, 64), since },
        type: QueryTypes.SELECT,
      },
    );
    return row?.count ?? 0;
  }

  public async purgeExpired(): Promise<number> {
    const [, result] = await this.sequelize.query(
      `DELETE FROM "${this.schema}"."admin_access_logs"
        WHERE "occurred_at" < now() - interval '${RETENTION}'`,
    );
    return rowCountOf(result);
  }
}
