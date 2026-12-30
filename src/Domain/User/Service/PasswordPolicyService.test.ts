import { type MockProxy, mock } from "vitest-mock-extended";
import {
  Configuration,
  ConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  checkNewPassword,
  PasswordPolicyService,
} from "./PasswordPolicyService.js";

function repositoryWith(values: Record<string, unknown>) {
  const repository = mock<IConfigurationRepository>();
  repository.queryByKeys.mockImplementation(async (request) => {
    const keys = request.data ?? [];
    const found = keys
      .filter((key) => key in values)
      .map((key) =>
        Configuration.builder()
          .setKey(new ConfigurationKey(key))
          .setValue(values[key] as never)
          .setType(typeof values[key] === "boolean" ? "boolean" : "number")
          .setCategory("security")
          .setTargetServices(["all"])
          .build(),
      );
    return new ResponseModel<Configuration[]>("q").withResponse(found);
  });
  return repository;
}

describe("PasswordPolicyService", () => {
  let logger: MockProxy<ILogger>;

  beforeEach(() => {
    logger = mock<ILogger>();
  });

  it("reads all security.password.* keys in a single batched query", async () => {
    const repository = repositoryWith({
      "security.password.min_length": 12,
      "security.password.require_uppercase": true,
      "security.password.require_numbers": false,
      "security.password.require_special": true,
    });
    const service = new PasswordPolicyService(repository, logger);

    expect((await service.getPolicy()).toJSON()).toMatchObject({
      minLength: 12,
      requireNumbers: false,
    });
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);
    expect(repository.queryByKey).not.toHaveBeenCalled();
  });

  it("caches within TTL and reloads immediately when invalidated", async () => {
    let now = 0;
    const values: Record<string, unknown> = {
      "security.password.min_length": 10,
      "security.password.reset_expiry": 1_800_000,
    };
    const repository = repositoryWith(values);
    const service = new PasswordPolicyService(repository, logger, () => now);

    expect((await service.getPolicy()).minLength).toBe(10);
    expect(await service.getResetExpiryMs()).toBe(1_800_000);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);

    // Still cached before TTL expires
    values["security.password.min_length"] = 14;
    now = 59_000;
    expect((await service.getPolicy()).minLength).toBe(10);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(1);

    // Configuration update invalidates immediately
    service.invalidate();
    expect((await service.getPolicy()).minLength).toBe(14);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(2);

    // Fallback TTL reloads even without invalidation
    values["security.password.min_length"] = 16;
    now += 60_000;
    expect((await service.getPolicy()).minLength).toBe(16);
    expect(repository.queryByKeys).toHaveBeenCalledTimes(3);
  });

  it("falls back to the default when keys are missing, errored or unreadable", async () => {
    const failing = mock<IConfigurationRepository>();
    failing.queryByKeys.mockRejectedValue(new Error("db down"));
    const errored = mock<IConfigurationRepository>();
    errored.queryByKeys.mockResolvedValue(
      new ResponseModel<Configuration[]>("q").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "db error",
      ),
    );

    expect(
      (await new PasswordPolicyService(repositoryWith({}), logger).getPolicy())
        .minLength,
    ).toBe(8);
    expect(
      (await new PasswordPolicyService(failing, logger).getPolicy())
        .requireSpecial,
    ).toBe(true);
    expect(
      (await new PasswordPolicyService(errored, logger).getPolicy()).minLength,
    ).toBe(8);
  });

  it("reads the reset link validity, ignoring invalid values", async () => {
    expect(
      await new PasswordPolicyService(
        repositoryWith({ "security.password.reset_expiry": 1_800_000 }),
        logger,
      ).getResetExpiryMs(),
    ).toBe(1_800_000);
    expect(
      await new PasswordPolicyService(
        repositoryWith({ "security.password.reset_expiry": -1 }),
        logger,
      ).getResetExpiryMs(),
    ).toBeNull();
  });

  it("checkNewPassword returns the rule and logs the refusal without the password", async () => {
    const service = new PasswordPolicyService(
      repositoryWith({ "security.password.min_length": 12 }),
      logger,
    );

    await expect(
      checkNewPassword(service, logger, "Short1!x", "Sign-up"),
    ).resolves.toContain("between 12 and 64");
    expect(logger.info).toHaveBeenCalledWith(
      "[PASSWORD POLICY] Sign-up refused: length",
    );
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("Short1!x");
    await expect(
      checkNewPassword(service, logger, "LongEnough12!", "Sign-up"),
    ).resolves.toBeNull();
  });

  it("checkNewPassword says why a password too long in bytes is refused (AUTH-14)", async () => {
    const service = new PasswordPolicyService(repositoryWith({}), logger);

    const refusal = await checkNewPassword(
      service,
      logger,
      `Aa1!${"é".repeat(40)}`,
      "Sign-up",
    );

    expect(refusal).toContain("between 8 and 64");
    expect(refusal).toContain("at most 72 bytes");
    expect(logger.info).toHaveBeenCalledWith(
      "[PASSWORD POLICY] Sign-up refused: bytes",
    );
  });
});
