import { mock } from "vitest-mock-extended";
import {
  Configuration,
  ConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  SERVICE_ALERT_KEYS,
  ServiceAlertPolicy,
} from "../Entity/ServiceAlertPolicy.js";
import {
  isServiceAlertPolicyKey,
  ServiceAlertPolicyService,
} from "./ServiceAlertPolicyService.js";

const entry = (key: string, value: string | number) =>
  Configuration.builder()
    .setKey(new ConfigurationKey(key))
    .setValue(value)
    .setType(typeof value === "number" ? "number" : "string")
    .setCategory("monitoring")
    .setTargetServices(["all"])
    .build();

describe("ServiceAlertPolicyService", () => {
  it("reads both keys in one batched query, caches within TTL and reloads on invalidate", async () => {
    let threshold = 5;
    const repository = mock<IConfigurationRepository>();
    repository.queryByKeys.mockImplementation(async () =>
      new ResponseModel<Configuration[]>("t").withResponse([
        entry(SERVICE_ALERT_KEYS.recipients, "ops@example.com"),
        entry(SERVICE_ALERT_KEYS.failuresBeforeAlert, threshold),
      ]),
    );
    let now = 0;
    const service = new ServiceAlertPolicyService(
      repository,
      mock<ILogger>(),
      () => now,
    );

    const policy = await service.getPolicy();
    expect(policy.recipients).toEqual(["ops@example.com"]);
    expect(policy.failuresBeforeAlert).toBe(5);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);
    expect(repository.queryByKey).not.toHaveBeenCalled();

    now = 59_000;
    await service.getPolicy();
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);

    threshold = 3;
    service.invalidate();
    expect((await service.getPolicy()).failuresBeforeAlert).toBe(3);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(2);

    now += 60_000;
    await service.getPolicy();
    expect(repository.queryByKeys).toHaveBeenCalledTimes(3);
  });

  it("identifies watched service alert keys", () => {
    expect(isServiceAlertPolicyKey(SERVICE_ALERT_KEYS.recipients)).toBe(true);
    expect(isServiceAlertPolicyKey("general.site_name")).toBe(false);
  });

  it("takes the default, so no alert, when the query rejects", async () => {
    const repository = mock<IConfigurationRepository>();
    repository.queryByKeys.mockRejectedValue(new Error("database down"));
    const logger = mock<ILogger>();

    const policy = await new ServiceAlertPolicyService(
      repository,
      logger,
    ).getPolicy();

    expect(policy).toEqual(ServiceAlertPolicy.DEFAULT);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("takes the default when keys are absent or the repository returns an error", async () => {
    const empty = mock<IConfigurationRepository>();
    empty.queryByKeys.mockResolvedValue(
      new ResponseModel<Configuration[]>("t").withResponse([]),
    );
    expect(
      await new ServiceAlertPolicyService(empty, mock<ILogger>()).getPolicy(),
    ).toEqual(ServiceAlertPolicy.DEFAULT);

    const errored = mock<IConfigurationRepository>();
    errored.queryByKeys.mockResolvedValue(
      new ResponseModel<Configuration[]>("t").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Database error",
      ),
    );
    expect(
      await new ServiceAlertPolicyService(errored, mock<ILogger>()).getPolicy(),
    ).toEqual(ServiceAlertPolicy.DEFAULT);
  });
});
