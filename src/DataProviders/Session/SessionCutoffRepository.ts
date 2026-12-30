import { QueryTypes, type Sequelize, type Transaction } from "sequelize";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { transactionOf } from "../transactionOf.js";

// The table of migration 0042
const USER_SESSION_CUTOFF_TABLE = "user_session_cutoff";

/** Short TTL keeping multi-instance revocation lag bounded while removing per-request SELECTs. */
const SESSION_CUTOFF_CACHE_TTL_MS = 5_000;
/** Hard cap on cached account entries so distinct subjects cannot grow memory unboundedly. */
const SESSION_CUTOFF_CACHE_MAX_ENTRIES = 1_000;

export interface SessionCutoffCacheOptions {
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

const tableOf = (schema: string) =>
  `"${schema}"."${USER_SESSION_CUTOFF_TABLE}"`;

/**
 * Ends every session of the account signed in before `atSeconds`, in the
 * transaction given: also written by the password changes, with the new
 * password. The later of the two times is kept. An unknown account is left
 * alone, so that a cut written before an action never fails it.
 */
export async function cutSessions(
  sequelize: Sequelize,
  schema: string,
  { userId, atSeconds }: { userId: string; atSeconds: number },
  transaction?: Transaction,
): Promise<void> {
  await sequelize.query(
    `INSERT INTO ${tableOf(schema)} ("user_id", "cutoff_at")
     SELECT "id", to_timestamp(:atSeconds) FROM "${schema}"."user"
      WHERE "id" = :userId
     ON CONFLICT ("user_id") DO UPDATE
       SET "cutoff_at" = GREATEST(${tableOf(schema)}."cutoff_at",
                                  EXCLUDED."cutoff_at")`,
    { replacements: { userId, atSeconds }, transaction },
  );
}

/**
 * The time before which the sessions of each account are refused.
 * Reads are cached briefly in memory (bounded size and short TTL) and
 * invalidated immediately on local cuts (including after transaction commit).
 */
export class SessionCutoffRepositoryImpl implements ISessionCutoffRepository {
  private readonly cache = new Map<
    string,
    { value: number | null; expiresAt: number }
  >();
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;

  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
    options: SessionCutoffCacheOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? SESSION_CUTOFF_CACHE_TTL_MS;
    this.maxCacheEntries =
      options.maxCacheEntries ?? SESSION_CUTOFF_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  public invalidate(userId: string): void {
    this.cache.delete(userId);
  }

  public async cutAll(
    userId: string,
    atSeconds: number,
    scope?: TransactionScope,
  ): Promise<void> {
    const transaction = transactionOf(scope, this.sequelize);
    await cutSessions(
      this.sequelize,
      this.schema,
      { userId, atSeconds },
      transaction,
    );
    this.invalidate(userId);
    if (transaction) {
      // Re-invalidate once committed in case a concurrent read cached the pre-commit value
      transaction.afterCommit(() => {
        this.invalidate(userId);
      });
    }
  }

  public async cutoffOf(userId: string): Promise<number | null> {
    const now = this.now();
    const cached = this.cache.get(userId);
    if (cached && now < cached.expiresAt) {
      return cached.value;
    }

    const [row] = await this.sequelize.query<{ cutoff: string | number }>(
      `SELECT floor(extract(epoch FROM "cutoff_at")) AS "cutoff"
         FROM ${tableOf(this.schema)} WHERE "user_id" = :userId`,
      { replacements: { userId }, type: QueryTypes.SELECT },
    );
    const value = row ? Number(row.cutoff) : null;
    this.remember(userId, value, this.now());
    return value;
  }

  private remember(userId: string, value: number | null, now: number): void {
    if (this.cacheTtlMs <= 0 || this.maxCacheEntries <= 0) return;
    this.cache.delete(userId);
    if (this.cache.size >= this.maxCacheEntries) {
      for (const [key, entry] of this.cache) {
        if (now >= entry.expiresAt) this.cache.delete(key);
      }
      while (this.cache.size >= this.maxCacheEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    this.cache.set(userId, { value, expiresAt: now + this.cacheTtlMs });
  }
}
