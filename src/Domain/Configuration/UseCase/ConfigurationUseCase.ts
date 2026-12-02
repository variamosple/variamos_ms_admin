import type { ActivityValues } from "#src/Domain/Activity/ActivityEntry.js";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { journalIn, withJournal } from "#src/Domain/Activity/withJournal.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { refusalOfConfigurationValue } from "../Entity/AppliedConfigurationKeys.js";
import {
  Configuration,
  ConfigurationKey,
  type ConfigurationValue,
  type EnvironmentScope,
} from "../Entity/Configuration.js";
import { SITE_NAME_KEY, siteNameOf } from "../Entity/SiteName.js";
import type { IConfigEventPublisher } from "../Event/IConfigEventPublisher.js";
import type {
  ConfigurationFilter,
  IConfigurationRepository,
} from "../Repository/IConfigurationRepository.js";

export interface UpdateConfigurationRequest {
  key: string;
  // Missing when the body has none: updateValue refuses it
  value: ConfigurationValue | undefined;
  operatorId: string;
}

/** A setting created from the screen (EV-18 lot C.3). */
export interface CreateConfigurationRequest {
  key: string | undefined;
  // Missing when the body has none: the use case refuses it
  value: ConfigurationValue | undefined;
  type: Configuration["type"] | undefined;
  category: Configuration["category"] | undefined;
  isSecret: boolean;
  environmentScope: EnvironmentScope;
  targetServices: string[];
  description?: string;
  operatorId: string;
}

/**
 * How long the site name is kept in memory: the route that gives it needs no
 * sign-in, so the database is read once a minute at most, whatever comes in.
 */
export const SITE_NAME_CACHE_MS = 60 * 1000;

export class ConfigurationUseCase {
  private cachedSiteName?: { name: string; readAt: number };

  public constructor(
    private readonly configurationRepository: IConfigurationRepository,
    private readonly configEventPublisher: IConfigEventPublisher,
    private readonly journal: IActivityJournal,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The name the browser tabs show (EV-87 lot 2). A key that cannot be read,
   * or a value the tabs cannot show, gives VariaMos; a failed read is kept
   * the same minute, so that a database in trouble is not read more often.
   */
  public async getSiteName(): Promise<string> {
    const cached = this.cachedSiteName;
    if (cached && this.now() - cached.readAt < SITE_NAME_CACHE_MS) {
      return cached.name;
    }
    let configured: unknown;
    try {
      const response = await this.configurationRepository.queryByKey(
        new RequestModel<string>("getSiteName", SITE_NAME_KEY),
      );
      configured = response.data?.value;
    } catch {
      // The repository logs its own failures; the default applies
    }
    const name = siteNameOf(configured);
    this.cachedSiteName = { name, readAt: this.now() };
    return name;
  }

  public async queryConfigurations(
    request: RequestModel<ConfigurationFilter>,
  ): Promise<ResponseModel<Configuration[]>> {
    return await this.configurationRepository.queryConfigurations(request);
  }

  public async queryByKey(
    request: RequestModel<string>,
  ): Promise<ResponseModel<Configuration>> {
    return await this.configurationRepository.queryByKey(request);
  }

  /**
   * Within a scope (a planned change applied, INF-06), the value and its
   * journal line are written in the transaction, and the event is published
   * once it is committed.
   */
  public async updateConfiguration(
    request: RequestModel<UpdateConfigurationRequest>,
    scope?: TransactionScope,
  ): Promise<ResponseModel<Configuration>> {
    // Display values: a secret is kept as its mask, never in clear (T-13)
    let change: { before: ActivityValues; after: ActivityValues } | undefined;
    return await withJournal(
      journalIn(this.journal, scope),
      {
        actorId: request.data?.operatorId,
        action: "configuration.update",
        entityType: "configuration",
        entityId: request.data?.key,
        transactionId: request.transactionId,
      },
      () =>
        this.applyUpdate(
          request,
          (before, after) => {
            change = { before: { value: before }, after: { value: after } };
          },
          scope,
        ),
      () => change ?? {},
    );
  }

  /**
   * Adds a setting (EV-18 lot C.3). It is never read-only nor MFA-protected:
   * those flags protect what a deployment relies on, set by a migration.
   */
  public async createConfiguration(
    request: RequestModel<CreateConfigurationRequest>,
  ): Promise<ResponseModel<Configuration>> {
    // Display value: a secret is kept as its mask, never in clear (T-13)
    let created: ActivityValues | undefined;
    return await withJournal(
      this.journal,
      {
        actorId: request.data?.operatorId,
        action: "configuration.create",
        entityType: "configuration",
        entityId: request.data?.key,
        transactionId: request.transactionId,
      },
      () =>
        this.applyCreate(request, (value) => {
          created = { value };
        }),
      () => (created ? { after: created } : {}),
    );
  }

  private async applyCreate(
    request: RequestModel<CreateConfigurationRequest>,
    onCreate: (value: ConfigurationValue) => void,
  ): Promise<ResponseModel<Configuration>> {
    const transactionId = request.transactionId;
    const response = new ResponseModel<Configuration>(transactionId);
    const data = request.data;

    if (!data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }
    if (data.value === undefined) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "A configuration needs a value.",
      );
    }
    const { type, category } = data;
    if (!type || !category) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "A configuration needs a type and a category.",
      );
    }

    // The entity checks the key, the type, the category and the services
    let configuration: Configuration;
    try {
      configuration = new Configuration({
        key: new ConfigurationKey(data.key ?? ""),
        value: data.value,
        type,
        category,
        requiresMfa: false,
        isSecret: data.isSecret,
        environmentScope: data.environmentScope,
        isReadOnly: false,
        targetServices: data.targetServices,
        description: data.description,
        updatedBy: data.operatorId,
      });
    } catch (e) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        errorMessage(e),
      );
    }

    // A key the code reads takes only the values it accepts (EV-18)
    const refusal = refusalOfConfigurationValue(
      configuration.key.getValue(),
      configuration.value,
    );
    if (refusal) {
      return response.withError(DomainErrorCodes.INVALID_INPUT, refusal);
    }

    const createResponse =
      await this.configurationRepository.createConfiguration(
        new RequestModel(transactionId, configuration),
      );

    if (!createResponse.errorCode && createResponse.data) {
      onCreate(createResponse.data.getDisplayValue());
      if (createResponse.data.key.getValue() === SITE_NAME_KEY) {
        this.cachedSiteName = undefined;
      }
      await this.configEventPublisher.publishConfigUpdated(createResponse.data);
    }

    return createResponse;
  }

  private async applyUpdate(
    request: RequestModel<UpdateConfigurationRequest>,
    onChange: (before: ConfigurationValue, after: ConfigurationValue) => void,
    scope?: TransactionScope,
  ): Promise<ResponseModel<Configuration>> {
    const transactionId = request.transactionId;
    const response = new ResponseModel<Configuration>(transactionId);

    if (!request.data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }

    const { key, value, operatorId } = request.data;

    // 1. Fetch current configuration to check its security metadata
    const queryRequest = new RequestModel<string>(transactionId, key);
    const existingConfigResponse =
      await this.configurationRepository.queryByKey(queryRequest);

    if (existingConfigResponse.errorCode) {
      return response.copyErrorWithPromise(existingConfigResponse);
    }

    const configuration = existingConfigResponse.data;
    if (!configuration) {
      return response.withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        `Configuration with key '${key}' not found.`,
      );
    }

    // 2. MFA-protected keys need a server-side proof, which does not exist
    // yet (T-10, two-factor authentication spec of 2026-10-17)
    if (configuration.requiresMfa) {
      return response.withError(
        DomainErrorCodes.MFA_REQUIRED,
        `Updating configuration '${key}' requires MFA validation.`,
      );
    }

    // 3. A value the code would replace by its default is refused (EV-18)
    const refusal = refusalOfConfigurationValue(key, value);
    if (refusal) {
      return response.withError(DomainErrorCodes.INVALID_INPUT, refusal);
    }

    // 4. Mutate domain entity state (validates type invariants and readonly flag)
    const before = configuration.getDisplayValue();
    try {
      configuration.updateValue(value, operatorId);
    } catch (e) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        errorMessage(e),
      );
    }

    // 5. Persist updated configuration
    // The value updateValue accepted, missing no more
    const updateRequest = new RequestModel(transactionId, {
      key,
      value: configuration.value,
      operatorId,
    });
    const updateResponse = await (scope
      ? this.configurationRepository.updateConfiguration(updateRequest, scope)
      : this.configurationRepository.updateConfiguration(updateRequest));

    if (!updateResponse.errorCode) {
      onChange(before, configuration.getDisplayValue());
      // A new site name shows at the next page opened, not a minute later
      if (key === SITE_NAME_KEY) this.cachedSiteName = undefined;
    }

    // 6. Publish config updated event on success
    const updated = updateResponse.data;
    if (!updateResponse.errorCode && updated) {
      const publish = () =>
        this.configEventPublisher.publishConfigUpdated(updated);
      if (scope) scope.afterCommit(publish);
      else await publish();
    }

    return updateResponse;
  }
}
