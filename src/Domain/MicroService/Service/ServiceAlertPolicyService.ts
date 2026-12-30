import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  SERVICE_ALERT_KEYS,
  ServiceAlertPolicy,
} from "../Entity/ServiceAlertPolicy.js";

export interface IServiceAlertPolicyProvider {
  getPolicy(): Promise<ServiceAlertPolicy>;
}

const CACHE_MS = 60 * 1000;
const SERVICE_ALERT_KEY_LIST = Object.values(SERVICE_ALERT_KEYS);
const SERVICE_ALERT_KEY_SET: ReadonlySet<string> = new Set(
  SERVICE_ALERT_KEY_LIST,
);

/** True when `key` affects the monitoring alert recipients or threshold. */
export const isServiceAlertPolicyKey = (key: string): boolean =>
  SERVICE_ALERT_KEY_SET.has(key);

/**
 * Reads the `monitoring.alerts.*` keys in one batched query and caches the
 * policy in memory (invalidated immediately on configuration updates, with a
 * 60 s fallback TTL). Missing or unreadable keys fall back to defaults.
 */
export class ServiceAlertPolicyService implements IServiceAlertPolicyProvider {
  private cached: { policy: ServiceAlertPolicy; until: number } | null = null;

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

  public async getPolicy(): Promise<ServiceAlertPolicy> {
    if (this.cached && this.now() < this.cached.until) {
      return this.cached.policy;
    }
    try {
      const response = await this.configurationRepository.queryByKeys(
        new RequestModel<string[]>("readServiceAlertPolicy", [
          ...SERVICE_ALERT_KEY_LIST,
        ]),
      );
      if (response.errorCode) {
        this.logger.warn(
          `Could not read service alert policy keys: ${response.message ?? response.errorCode}`,
        );
        return ServiceAlertPolicy.DEFAULT;
      }
      const values = new Map(
        (response.data ?? []).map((config) => [
          config.key.getValue(),
          config.value,
        ]),
      );
      const policy = ServiceAlertPolicy.fromConfiguration({
        recipients: values.get(SERVICE_ALERT_KEYS.recipients),
        failuresBeforeAlert: values.get(SERVICE_ALERT_KEYS.failuresBeforeAlert),
      });
      this.cached = { policy, until: this.now() + CACHE_MS };
      return policy;
    } catch (error) {
      this.logger.warn(
        `Could not read service alert policy keys: ${errorMessage(error)}`,
      );
      return ServiceAlertPolicy.DEFAULT;
    }
  }
}
