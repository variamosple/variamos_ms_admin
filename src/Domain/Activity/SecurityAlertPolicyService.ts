import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  SECURITY_ALERT_KEYS,
  SecurityAlertPolicy,
} from "./SecurityAlertPolicy.js";

export interface ISecurityAlertPolicyProvider {
  getPolicy(): Promise<SecurityAlertPolicy>;
}

const CACHE_MS = 60 * 1000;
const SECURITY_ALERT_ENTRIES = Object.entries(SECURITY_ALERT_KEYS);
const SECURITY_ALERT_KEY_LIST = Object.values(SECURITY_ALERT_KEYS);
const SECURITY_ALERT_KEY_SET: ReadonlySet<string> = new Set(
  SECURITY_ALERT_KEY_LIST,
);

/** True when `key` affects the security alert thresholds. */
export const isSecurityAlertPolicyKey = (key: string): boolean =>
  SECURITY_ALERT_KEY_SET.has(key);

/**
 * Reads all `security.alerts.*` keys in one batched query and caches the
 * policy in memory (invalidated immediately on configuration updates, with a
 * 60 s fallback TTL). Missing or unreadable keys fall back to defaults.
 */
export class SecurityAlertPolicyService
  implements ISecurityAlertPolicyProvider
{
  private cached: { policy: SecurityAlertPolicy; until: number } | null = null;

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

  public async getPolicy(): Promise<SecurityAlertPolicy> {
    if (this.cached && this.now() < this.cached.until) {
      return this.cached.policy;
    }
    try {
      const response = await this.configurationRepository.queryByKeys(
        new RequestModel<string[]>("readSecurityAlertPolicy", [
          ...SECURITY_ALERT_KEY_LIST,
        ]),
      );
      if (response.errorCode) {
        this.logger.warn(
          `Could not read security alert policy keys: ${response.message ?? response.errorCode}`,
        );
        return SecurityAlertPolicy.fromConfiguration({});
      }
      const values = new Map(
        (response.data ?? []).map((config) => [
          config.key.getValue(),
          config.value,
        ]),
      );
      const policy = SecurityAlertPolicy.fromConfiguration(
        Object.fromEntries(
          SECURITY_ALERT_ENTRIES.map(([name, key]) => [name, values.get(key)]),
        ),
      );
      this.cached = { policy, until: this.now() + CACHE_MS };
      return policy;
    } catch (error) {
      this.logger.warn(
        `Could not read security alert policy keys: ${errorMessage(error)}`,
      );
      return SecurityAlertPolicy.fromConfiguration({});
    }
  }
}
