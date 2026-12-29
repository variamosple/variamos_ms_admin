import { Op, type Transaction } from "sequelize";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { SECRET_MASK } from "#src/Domain/Core/Secret/SecretMask.js";
import { MicroServiceConfigItem } from "#src/Domain/MicroService/Entity/MicroServiceConfigItem.js";
import type { IMicroServiceConfigRepository } from "#src/Domain/MicroService/Repository/IMicroServiceConfigRepository.js";
import {
  type ConfigurationUpdateRefusal,
  readConfigurationValue,
  refuseConfigurationUpdate,
} from "#src/Domain/MicroService/Service/ConfigurationUpdateRule.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { ConfigurationModel } from "../Configuration/Configuration.js";
import type { SecretConfigurationValue } from "../Configuration/SecretConfigurationValue.js";
import { logRepositoryError } from "../logRepositoryError.js";
import { MicroServiceAuditLogModel } from "./MicroServiceAuditLogModel.js";

interface ServiceConfigurationChange {
  serviceName: string;
  key: string;
  value: string;
  operatorId: string;
}

/** The configuration of each service; a secret is stored encrypted and shown masked. */
export class MicroServiceConfigRepositoryImpl
  implements IMicroServiceConfigRepository
{
  private readonly secrets: SecretConfigurationValue;

  public constructor(config: { secrets: SecretConfigurationValue }) {
    this.secrets = config.secrets;
  }

  /** The value as text, in clear; the mask when a secret cannot be decrypted. */
  private displayedValueOf(config: ConfigurationModel): string {
    const value = config.isSecret
      ? (this.secrets.decrypt(config.key, config.value) ?? SECRET_MASK)
      : config.value;
    return typeof value === "string" ? value : JSON.stringify(value);
  }

  public async queryConfigurations(
    request: RequestModel<string>,
  ): Promise<ResponseModel<MicroServiceConfigItem[]>> {
    const response = new ResponseModel<MicroServiceConfigItem[]>(
      request.transactionId,
    );
    const serviceName = request.data;
    if (!serviceName) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Service name is required",
      );
    }

    try {
      // Find configurations targeted to this specific service OR targeted to "all"
      const configs = await ConfigurationModel.findAll({
        where: {
          [Op.or]: [
            { targetServices: { [Op.contains]: [serviceName] } },
            { targetServices: { [Op.contains]: ["all"] } },
          ],
        },
        order: [["key", "ASC"]],
      });

      response.data = configs.map((c) => this.configItemOf(c, serviceName));
      response.totalCount = configs.length;
    } catch (error) {
      logRepositoryError(
        "MicroServiceConfigRepository.queryConfigurations",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to query configurations",
      );
    }

    return response;
  }

  public async updateConfiguration(
    request: RequestModel<{
      serviceName: string;
      key: string;
      value: string;
      operatorId: string;
    }>,
  ): Promise<ResponseModel<MicroServiceConfigItem>> {
    const response = new ResponseModel<MicroServiceConfigItem>(
      request.transactionId,
    );
    if (!request.data?.serviceName || !request.data?.key) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Service name and key are required",
      );
    }
    const { serviceName, key, value, operatorId } = request.data;

    try {
      const change = { serviceName, key, value, operatorId };
      // The value and its line of the audit log are written together
      const written = await VARIAMOS_ORM.transaction((transaction) =>
        this.write(change, transaction),
      );
      if ("errorCode" in written) {
        return response.withError(written.errorCode, written.message);
      }
      response.data = this.configItemOf(written, serviceName);
    } catch (error) {
      logRepositoryError(
        "MicroServiceConfigRepository.updateConfiguration",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to update configuration",
      );
    }

    return response;
  }

  /**
   * Writes the value and its line of the audit log; returns the refusal when
   * the key cannot be updated from a service page. The row is locked so two
   * concurrent updates do not race.
   */
  private async write(
    change: ServiceConfigurationChange,
    transaction: Transaction,
  ): Promise<ConfigurationModel | ConfigurationUpdateRefusal> {
    const { serviceName, key, value, operatorId } = change;
    const existing = await ConfigurationModel.findOne({
      where: { key },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    const refusal = refuseConfigurationUpdate(
      { serviceName, key, value },
      existing,
    );
    if (refusal || !existing) {
      return (
        refusal ?? {
          errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
          message: `Configuration '${key}' does not exist: create new keys on the configuration page.`,
        }
      );
    }

    const failure = await this.writeExisting(existing, change, transaction);
    if (failure) return failure;

    await MicroServiceAuditLogModel.create(
      {
        serviceName,
        actionType: "CONFIG_UPDATE",
        details: { key, newValue: value },
        performedBy: operatorId,
      },
      { transaction },
    );
    return existing;
  }

  /** Writes the new value of a known non-secret key. */
  private async writeExisting(
    existing: ConfigurationModel,
    change: ServiceConfigurationChange,
    transaction: Transaction,
  ): Promise<ConfigurationUpdateRefusal | null> {
    const { key, value, operatorId } = change;
    const parsedValue = readConfigurationValue(value, existing.type);
    if (parsedValue === undefined) {
      return {
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: `The value does not match the type of '${key}'.`,
      };
    }
    await existing.update(
      {
        value: parsedValue,
        updatedBy: operatorId,
      },
      { transaction },
    );
    return null;
  }

  // A configuration as the service's configuration list shows it
  private configItemOf(
    config: ConfigurationModel,
    serviceName: string,
  ): MicroServiceConfigItem {
    return new MicroServiceConfigItem({
      id: config.id,
      serviceName,
      key: config.key,
      value: this.displayedValueOf(config),
      type: config.type || "string",
      isSecret: config.isSecret,
      isReadOnly: config.isReadOnly,
      description: config.description,
      updatedBy: config.updatedBy,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    });
  }
}
