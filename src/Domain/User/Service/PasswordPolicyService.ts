import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { PasswordPolicy } from "#src/Domain/User/Entity/PasswordPolicy.js";

export const PASSWORD_POLICY_KEYS = {
  minLength: "security.password.min_length",
  requireUppercase: "security.password.require_uppercase",
  requireNumbers: "security.password.require_numbers",
  requireSpecial: "security.password.require_special",
} as const;
export const PASSWORD_RESET_EXPIRY_KEY = "security.password.reset_expiry";
/** A reset link is valid one hour at most, whatever the key says. */
export const MAX_PASSWORD_RESET_EXPIRY_MS = 60 * 60 * 1000;

const ALL_PASSWORD_KEYS: readonly string[] = [
  PASSWORD_POLICY_KEYS.minLength,
  PASSWORD_POLICY_KEYS.requireUppercase,
  PASSWORD_POLICY_KEYS.requireNumbers,
  PASSWORD_POLICY_KEYS.requireSpecial,
  PASSWORD_RESET_EXPIRY_KEY,
];
const ALL_PASSWORD_KEY_SET: ReadonlySet<string> = new Set(ALL_PASSWORD_KEYS);

const CACHE_MS = 60 * 1000;

/** True when `key` affects the password policy or reset link expiry. */
export const isPasswordPolicyKey = (key: string): boolean =>
  ALL_PASSWORD_KEY_SET.has(key);

export interface IPasswordPolicyProvider {
  getPolicy(): Promise<PasswordPolicy>;
  /** The configured reset link validity in ms, or null when not set. */
  getResetExpiryMs(): Promise<number | null>;
}

/** The fixed default, for callers and tests without configuration. */
export const DEFAULT_PASSWORD_POLICY_PROVIDER: IPasswordPolicyProvider = {
  getPolicy: async () => PasswordPolicy.DEFAULT,
  getResetExpiryMs: async () => null,
};

interface CachedPasswordSettings {
  policy: PasswordPolicy;
  resetExpiryMs: number | null;
  until: number;
}

/**
 * Reads all `security.password.*` keys in one batched query and caches the
 * result in memory (with immediate invalidation on configuration updates and
 * a 60 s fallback TTL). Missing or unreadable keys fall back to defaults.
 */
export class PasswordPolicyService implements IPasswordPolicyProvider {
  private cached: CachedPasswordSettings | null = null;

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

  private async load(): Promise<{
    policy: PasswordPolicy;
    resetExpiryMs: number | null;
  }> {
    if (this.cached && this.now() < this.cached.until) {
      return this.cached;
    }
    try {
      const response = await this.configurationRepository.queryByKeys(
        new RequestModel<string[]>("readPasswordPolicy", [
          ...ALL_PASSWORD_KEYS,
        ]),
      );
      if (response.errorCode) {
        this.logger.warn(
          `Could not read password policy keys: ${response.message ?? response.errorCode}`,
        );
        return { policy: PasswordPolicy.DEFAULT, resetExpiryMs: null };
      }
      const values = new Map(
        (response.data ?? []).map((config) => [
          config.key.getValue(),
          config.value,
        ]),
      );
      const policy = PasswordPolicy.fromConfiguration({
        minLength: values.get(PASSWORD_POLICY_KEYS.minLength),
        requireUppercase: values.get(PASSWORD_POLICY_KEYS.requireUppercase),
        requireNumbers: values.get(PASSWORD_POLICY_KEYS.requireNumbers),
        requireSpecial: values.get(PASSWORD_POLICY_KEYS.requireSpecial),
      });
      const resetValue = values.get(PASSWORD_RESET_EXPIRY_KEY);
      const resetExpiryMs =
        typeof resetValue === "number" &&
        Number.isFinite(resetValue) &&
        resetValue > 0
          ? resetValue
          : null;
      this.cached = {
        policy,
        resetExpiryMs,
        until: this.now() + CACHE_MS,
      };
      return this.cached;
    } catch (error) {
      this.logger.warn(
        `Could not read password policy keys: ${errorMessage(error)}`,
      );
      return { policy: PasswordPolicy.DEFAULT, resetExpiryMs: null };
    }
  }

  public async getPolicy(): Promise<PasswordPolicy> {
    return (await this.load()).policy;
  }

  public async getResetExpiryMs(): Promise<number | null> {
    return (await this.load()).resetExpiryMs;
  }
}

/** Checks a new password against the configured policy; logs a refusal. */
export async function checkNewPassword(
  provider: IPasswordPolicyProvider,
  logger: ILogger,
  password: string,
  context: string,
): Promise<string | null> {
  const policy = await provider.getPolicy();
  const broken = policy.violations(password);
  if (broken.length === 0) return null;
  logger.info(`[PASSWORD POLICY] ${context} refused: ${broken.join(", ")}`);
  return broken.includes("bytes")
    ? `${policy.describe()} ${PasswordPolicy.BYTES_NOTE}`
    : policy.describe();
}
