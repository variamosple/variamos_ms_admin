import { Op, UniqueConstraintError, type WhereOptions } from "sequelize";
import logger from "#src/common/logger.js";
import {
  Configuration,
  ConfigurationKey,
  type ConfigurationValue,
  isConfigurationCategory,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type {
  ConfigurationFilter,
  IConfigurationRepository,
  UpdateConfigurationDto,
} from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { SECRET_MASK } from "#src/Domain/Core/Secret/SecretMask.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { BaseRepository } from "../BaseRepository.js";
import { logRepositoryError } from "../logRepositoryError.js";
import {
  transactionOf,
  withNestedTransactionIfActive,
} from "../transactionOf.js";
import { ConfigurationModel } from "./Configuration.js";
import type { SecretConfigurationValue } from "./SecretConfigurationValue.js";

export class ConfigurationRepositoryImpl
  extends BaseRepository
  implements IConfigurationRepository
{
  public constructor(private readonly secrets: SecretConfigurationValue) {
    super();
  }

  async queryConfigurations(
    request: RequestModel<ConfigurationFilter>,
  ): Promise<ResponseModel<Configuration[]>> {
    const response = new ResponseModel<Configuration[]>(request.transactionId);

    try {
      const { data: filter } = request;
      const where: WhereOptions = {};

      if (filter) {
        if (filter.category) {
          where.category = filter.category;
        }
        if (filter.environmentScope) {
          where.environmentScope = filter.environmentScope;
        }
      }

      const models = await ConfigurationModel.findAll({
        where,
        order: [["key", "ASC"]],
      });

      // Listing endpoints always mask secret values, so avoid decrypting them on GET
      response.data = models.flatMap((model) =>
        this.listedOf(model, { decryptSecrets: false }),
      );
    } catch (error) {
      logRepositoryError("Error in queryConfigurations", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async queryByKeys(
    request: RequestModel<string[]>,
  ): Promise<ResponseModel<Configuration[]>> {
    const response = new ResponseModel<Configuration[]>(request.transactionId);

    try {
      const keys = [...new Set((request.data ?? []).filter(Boolean))];
      if (keys.length === 0) {
        response.data = [];
        return response;
      }

      const models = await ConfigurationModel.findAll({
        where: { key: { [Op.in]: keys } },
        order: [["key", "ASC"]],
      });

      response.data = models.flatMap((model) =>
        this.listedOf(model, { decryptSecrets: true }),
      );
    } catch (error) {
      logRepositoryError("Error in queryByKeys", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async queryByKey(
    request: RequestModel<string>,
  ): Promise<ResponseModel<Configuration>> {
    const response = new ResponseModel<Configuration>(request.transactionId);

    try {
      const key = request.data;
      if (!key) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Configuration key is required.",
        );
      }

      const model = await ConfigurationModel.findOne({
        where: { key },
      });

      if (!model) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Configuration with key '${key}' not found.`,
        );
      }

      response.data = this.mapToDomain(model);
    } catch (error) {
      logRepositoryError("Error in queryByKey", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async updateConfiguration(
    request: RequestModel<UpdateConfigurationDto>,
    scope?: TransactionScope,
  ): Promise<ResponseModel<Configuration>> {
    const transaction = transactionOf(scope, VARIAMOS_ORM);
    const response = new ResponseModel<Configuration>(request.transactionId);

    try {
      const { data } = request;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Configuration data is required.",
        );
      }

      const { key, value, operatorId } = data;

      const model = await ConfigurationModel.findOne({
        where: { key },
        ...(transaction && { lock: transaction.LOCK.UPDATE, transaction }),
      });

      if (!model) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Configuration with key '${key}' not found.`,
        );
      }

      // A secret is never written in clear (T-13)
      if (model.isSecret && !this.secrets.canEncrypt()) {
        return response.withError(
          DomainErrorCodes.UNAVAILABLE,
          "Secret configurations cannot be changed: no encryption key is configured.",
        );
      }

      await ConfigurationModel.update(
        {
          value: model.isSecret ? this.secrets.encrypt(key, value) : value,
          updatedBy: operatorId,
        },
        { where: { key }, transaction },
      );

      // Reload to get updated timestamps and data
      const updatedModel = await ConfigurationModel.findOne({
        where: { key },
        transaction,
      });

      if (updatedModel) {
        response.data = this.mapToDomain(updatedModel);
      }
    } catch (error) {
      logRepositoryError("Error in updateConfiguration", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async createConfiguration(
    request: RequestModel<Configuration>,
  ): Promise<ResponseModel<Configuration>> {
    const response = new ResponseModel<Configuration>(request.transactionId);

    try {
      const configuration = request.data;
      if (!configuration) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Configuration data is required.",
        );
      }
      const key = configuration.key.getValue();

      // A secret is never written in clear (T-13)
      if (configuration.isSecret && !this.secrets.canEncrypt()) {
        return response.withError(
          DomainErrorCodes.UNAVAILABLE,
          "Secret configurations cannot be created: no encryption key is configured.",
        );
      }

      // The key is unique: an existing one is never overwritten. Not
      // findOrCreate: it creates a temporary function, a right the database
      // account of the service does not have in production.
      const model = await withNestedTransactionIfActive(
        VARIAMOS_ORM,
        (transaction) =>
          ConfigurationModel.create(
            {
              key,
              value: configuration.isSecret
                ? this.secrets.encrypt(key, configuration.value)
                : configuration.value,
              type: configuration.type,
              category: configuration.category,
              requiresMfa: configuration.requiresMfa,
              isSecret: configuration.isSecret,
              environmentScope: configuration.environmentScope,
              isReadOnly: configuration.isReadOnly,
              targetServices: configuration.targetServices,
              description: configuration.description,
              updatedBy: configuration.updatedBy,
            },
            ...(transaction ? [{ transaction }] : []),
          ),
      );

      response.data = this.mapToDomain(model);
    } catch (error) {
      if (error instanceof UniqueConstraintError && "key" in error.fields) {
        return response.withError(
          DomainErrorCodes.DUPLICATE_ENTITY,
          `Configuration with key '${request.data?.key.getValue()}' already exists.`,
        );
      }
      logRepositoryError("Error in createConfiguration", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  /** The value in clear; the mask when a secret is skipped or cannot be decrypted. */
  private clearValueOf(
    model: ConfigurationModel,
    decryptSecrets: boolean,
  ): ConfigurationValue {
    if (!model.isSecret) return model.value;
    if (!decryptSecrets) return SECRET_MASK;
    const value = this.secrets.decrypt(model.key, model.value);
    if (value === null) {
      logger.warn(
        `[Configuration] The secret '${model.key}' cannot be decrypted with the current key.`,
      );
      return SECRET_MASK;
    }
    return value;
  }

  /**
   * The setting of a row of the list, or none when the row breaks a rule
   * of the entity (key format, category, type): it is logged and left out,
   * so that one bad row does not fail the whole list. The message names the
   * key and the rule, never the value.
   */
  private listedOf(
    model: ConfigurationModel,
    options: { decryptSecrets: boolean },
  ): Configuration[] {
    try {
      return [this.mapToDomain(model, options)];
    } catch (error) {
      logger.warn(
        `[CONFIGURATION] Row ${model.id} left out of the list: ${errorMessage(error)}`,
      );
      return [];
    }
  }

  private mapToDomain(
    model: ConfigurationModel,
    { decryptSecrets }: { decryptSecrets: boolean } = { decryptSecrets: true },
  ): Configuration {
    const { category } = model;
    if (!isConfigurationCategory(category)) {
      throw new Error(`Unknown configuration category: '${category}'.`);
    }
    return Configuration.builder()
      .setId(model.id)
      .setKey(new ConfigurationKey(model.key))
      .setValue(this.clearValueOf(model, decryptSecrets))
      .setType(model.type)
      .setCategory(category)
      .setRequiresMfa(model.requiresMfa)
      .setIsSecret(model.isSecret)
      .setEnvironmentScope(model.environmentScope)
      .setIsReadOnly(model.isReadOnly)
      .setTargetServices(model.targetServices)
      .setDescription(model.description)
      .setUpdatedBy(model.updatedBy)
      .setCreatedAt(model.createdAt)
      .setUpdatedAt(model.updatedAt)
      .build();
  }
}
