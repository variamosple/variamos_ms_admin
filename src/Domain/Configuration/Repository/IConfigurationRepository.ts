import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import type {
  Configuration,
  ConfigurationValue,
} from "../Entity/Configuration.js";

export interface ConfigurationFilter {
  category?: string;
  environmentScope?: string;
}

export interface UpdateConfigurationDto {
  key: string;
  value: ConfigurationValue;
  operatorId: string;
}

export interface IConfigurationRepository {
  queryConfigurations(
    request: RequestModel<ConfigurationFilter>,
  ): Promise<ResponseModel<Configuration[]>>;

  queryByKey(
    request: RequestModel<string>,
  ): Promise<ResponseModel<Configuration>>;

  /** Fetches multiple configurations in one query; missing keys are omitted. */
  queryByKeys(
    request: RequestModel<string[]>,
  ): Promise<ResponseModel<Configuration[]>>;

  /** Within a scope, the row is locked and written in the transaction. */
  updateConfiguration(
    request: RequestModel<UpdateConfigurationDto>,
    scope?: TransactionScope,
  ): Promise<ResponseModel<Configuration>>;

  /** Adds a setting; DUPLICATE_ENTITY when its key is taken. */
  createConfiguration(
    request: RequestModel<Configuration>,
  ): Promise<ResponseModel<Configuration>>;
}
