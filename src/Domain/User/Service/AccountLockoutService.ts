import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { AccountLockoutPolicy } from "#src/Domain/User/Entity/AccountLockoutPolicy.js";

export const ACCOUNT_LOCKOUT_KEYS = {
  maxAttempts: "security.lockout.max_attempts",
  durationMinutes: "security.lockout.duration_minutes",
} as const;

const ACCOUNT_LOCKOUT_KEY_LIST = Object.values(ACCOUNT_LOCKOUT_KEYS);
const ACCOUNT_LOCKOUT_KEY_SET: ReadonlySet<string> = new Set(
  ACCOUNT_LOCKOUT_KEY_LIST,
);
const POLICY_CACHE_MS = 60 * 1000;

/** True when `key` affects the account lockout policy. */
export const isAccountLockoutPolicyKey = (key: string): boolean =>
  ACCOUNT_LOCKOUT_KEY_SET.has(key);

export interface IAccountLockoutPolicyProvider {
  getPolicy(): Promise<AccountLockoutPolicy>;
}

/** The fixed default, for callers and tests without configuration. */
export const DEFAULT_ACCOUNT_LOCKOUT_POLICY_PROVIDER: IAccountLockoutPolicyProvider =
  { getPolicy: async () => AccountLockoutPolicy.DEFAULT };

/**
 * Reads the `security.lockout.*` keys in one batched query and caches the
 * policy in memory (invalidated immediately on configuration updates, with a
 * 60 s fallback TTL). Missing or unreadable keys fall back to defaults.
 */
export class AccountLockoutPolicyService
  implements IAccountLockoutPolicyProvider
{
  private cached: { policy: AccountLockoutPolicy; until: number } | null = null;

  public constructor(
    private readonly configurationRepository: Pick<
      IConfigurationRepository,
      "queryByKeys"
    >,
    private readonly logger: ILogger,
    private readonly now: () => number = Date.now,
  ) {}

  public invalidate(): void {
    this.cached = null;
  }

  public async getPolicy(): Promise<AccountLockoutPolicy> {
    if (this.cached && this.now() < this.cached.until) {
      return this.cached.policy;
    }
    try {
      const response = await this.configurationRepository.queryByKeys(
        new RequestModel<string[]>("readAccountLockoutPolicy", [
          ...ACCOUNT_LOCKOUT_KEY_LIST,
        ]),
      );
      if (response.errorCode) {
        this.logger.warn(
          `Could not read account lockout policy keys: ${response.message ?? response.errorCode}`,
        );
        return AccountLockoutPolicy.DEFAULT;
      }
      const values = new Map(
        (response.data ?? []).map((config) => [
          config.key.getValue(),
          config.value,
        ]),
      );
      const policy = AccountLockoutPolicy.fromConfiguration({
        maxAttempts: values.get(ACCOUNT_LOCKOUT_KEYS.maxAttempts),
        durationMinutes: values.get(ACCOUNT_LOCKOUT_KEYS.durationMinutes),
      });
      this.cached = { policy, until: this.now() + POLICY_CACHE_MS };
      return policy;
    } catch (error) {
      this.logger.warn(
        `Could not read account lockout policy keys: ${errorMessage(error)}`,
      );
      return AccountLockoutPolicy.DEFAULT;
    }
  }
}

/** Reported once the failure that locks the account is recorded. */
interface AccountLocked {
  attempts: number;
  durationMinutes: number;
}

/** The outcome of one sign-in attempt, reported once it is known. */
export interface SignInAttempt {
  succeeded(): void;
  /** Returns the lock when this failure locks the account. */
  failed(): AccountLocked | null;
  /** No answer on the credentials (server error, client gone): not counted. */
  abandoned(): void;
}

export type SignInAdmission =
  | { locked: true; retryAfterMs: number }
  | { locked: false; attempt: SignInAttempt };

interface FailureCount {
  failures: number;
  lastFailureAt: number;
  lockedUntil: number | null;
}

const SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * Failed sign-ins in a row, per account (EV-87 lot 4). Accounts that do not
 * exist are counted the same way, so the answer never tells whether an
 * account exists. An attempt is counted when it starts, so that parallel
 * requests cannot go past the limit. Kept in memory: the service runs as a
 * single instance, and a restart clears the counts.
 */
export class AccountLockout {
  private readonly counts = new Map<string, FailureCount>();
  private lastSweepAt = 0;

  public constructor(
    private readonly policyProvider: IAccountLockoutPolicyProvider,
    private readonly now: () => number = Date.now,
  ) {}

  /** Admits an attempt on the account, or tells how long it stays locked. */
  public async admit(account: string): Promise<SignInAdmission> {
    const policy = await this.policyProvider.getPolicy();
    const now = this.now();
    this.sweep(now, policy.durationMs);

    let count = this.counts.get(account);
    if (count && this.isStale(count, now, policy.durationMs)) {
      this.counts.delete(account);
      count = undefined;
    }
    if (count?.lockedUntil && now < count.lockedUntil) {
      return { locked: true, retryAfterMs: count.lockedUntil - now };
    }
    if (!count) {
      count = { failures: 0, lastFailureAt: now, lockedUntil: null };
      this.counts.set(account, count);
    }
    if (count.failures >= policy.maxAttempts) {
      // The limit was lowered on the configuration screen
      count.lockedUntil = now + policy.durationMs;
      return { locked: true, retryAfterMs: policy.durationMs };
    }

    count.failures += 1;
    count.lastFailureAt = now;
    if (count.failures >= policy.maxAttempts) {
      count.lockedUntil = now + policy.durationMs;
    }
    return { locked: false, attempt: this.attempt(account, count, policy) };
  }

  private attempt(
    account: string,
    count: FailureCount,
    policy: AccountLockoutPolicy,
  ): SignInAttempt {
    let settled = false;
    const settle = () => {
      const first = !settled;
      settled = true;
      return first;
    };
    return {
      succeeded: () => {
        if (settle() && this.counts.get(account) === count) {
          this.counts.delete(account);
        }
      },
      failed: () => {
        if (!settle() || count.failures < policy.maxAttempts) return null;
        return {
          attempts: count.failures,
          durationMinutes: policy.durationMinutes,
        };
      },
      abandoned: () => {
        if (!settle()) return;
        count.failures = Math.max(0, count.failures - 1);
        if (count.failures < policy.maxAttempts) count.lockedUntil = null;
        if (count.failures === 0 && this.counts.get(account) === count) {
          this.counts.delete(account);
        }
      },
    };
  }

  /** Unlocked after the lock, forgotten when no failure for a duration. */
  private isStale(count: FailureCount, now: number, durationMs: number) {
    return count.lockedUntil
      ? now >= count.lockedUntil
      : now - count.lastFailureAt >= durationMs;
  }

  private sweep(now: number, durationMs: number) {
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;
    for (const [account, count] of this.counts) {
      if (this.isStale(count, now, durationMs)) this.counts.delete(account);
    }
  }
}
