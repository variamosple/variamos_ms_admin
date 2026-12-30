import { mock } from "vitest-mock-extended";
import {
  Configuration,
  ConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { SECURITY_ALERT_KEYS } from "./SecurityAlertPolicy.js";
import {
  isSecurityAlertPolicyKey,
  SecurityAlertPolicyService,
} from "./SecurityAlertPolicyService.js";

const entry = (key: string, value: number) =>
  Configuration.builder()
    .setKey(new ConfigurationKey(key))
    .setValue(value)
    .setType("number")
    .setCategory("security")
    .setTargetServices(["all"])
    .build();

describe("SecurityAlertPolicyService", () => {
  it("reads all keys in one batched query, caches within TTL and reloads on invalidate", async () => {
    let max = 4;
    const repository = mock<IConfigurationRepository>();
    repository.queryByKeys.mockImplementation(async () =>
      new ResponseModel<Configuration[]>("t").withResponse([
        entry(SECURITY_ALERT_KEYS.failedSignInsMax, max),
      ]),
    );
    let now = 0;
    const service = new SecurityAlertPolicyService(
      repository,
      mock<ILogger>(),
      () => now,
    );

    expect((await service.getPolicy()).failedSignIns.max).toBe(4);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);
    expect(repository.queryByKey).not.toHaveBeenCalled();

    now = 59_000;
    await service.getPolicy();
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);

    max = 7;
    service.invalidate();
    expect((await service.getPolicy()).failedSignIns.max).toBe(7);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(2);

    now += 60_000;
    await service.getPolicy();
    expect(repository.queryByKeys).toHaveBeenCalledTimes(3);
  });

  it("identifies watched security alert keys", () => {
    expect(isSecurityAlertPolicyKey(SECURITY_ALERT_KEYS.failedSignInsMax)).toBe(
      true,
    );
    expect(isSecurityAlertPolicyKey("general.site_name")).toBe(false);
  });

  it("takes the default when keys cannot be read or repository returns an error", async () => {
    const repository = mock<IConfigurationRepository>();
    repository.queryByKeys.mockRejectedValue(new Error("database down"));
    const logger = mock<ILogger>();

    const policy = await new SecurityAlertPolicyService(
      repository,
      logger,
    ).getPolicy();

    expect(policy.failedSignIns.max).toBe(10);
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not read security alert policy keys: database down",
    );

    const errored = mock<IConfigurationRepository>();
    errored.queryByKeys.mockResolvedValue(
      new ResponseModel<Configuration[]>("t").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "query failed",
      ),
    );
    const fallback = await new SecurityAlertPolicyService(
      errored,
      logger,
    ).getPolicy();
    expect(fallback.failedSignIns.max).toBe(10);
  });
});
