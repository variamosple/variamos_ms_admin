import { randomBytes } from "node:crypto";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { AesGcmSecretCipher } from "#src/Infrastructure/Security/AesGcmSecretCipher.js";
import { ConfigurationModel } from "./Configuration.js";
import { ConfigurationRepositoryImpl } from "./ConfigurationRepository.js";
import { SecretConfigurationValue } from "./SecretConfigurationValue.js";

// Plain stand-ins for Sequelize rows: only the fields the repository reads
const row = (overrides: Record<string, unknown>) => ({
  id: 1,
  key: "general.site_name",
  value: "VariaMos",
  type: "string",
  category: "general",
  requiresMfa: false,
  isSecret: false,
  environmentScope: "all",
  isReadOnly: false,
  targetServices: ["variamos_ms_admin"],
  ...overrides,
});

/** One bad row does not fail the list of all settings (MET-07). */
describe("ConfigurationRepositoryImpl.queryConfigurations", () => {
  const repository = new ConfigurationRepositoryImpl(
    new SecretConfigurationValue(new AesGcmSecretCipher(randomBytes(32))),
  );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("leaves out and logs a row the entity refuses, and lists the others", async () => {
    vi.spyOn(ConfigurationModel, "findAll").mockResolvedValue([
      row({ id: 1 }),
      row({ id: 2, key: "LOG_LEVEL", value: "debug", category: "env" }),
      row({ id: 3, key: "app.flag", category: "weird" }),
      row({ id: 4, key: "app.size", type: "number", value: "big" }),
      row({
        id: 5,
        key: "monitoring.alerts.recipients",
        category: "monitoring",
      }),
    ] as never);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const response = await repository.queryConfigurations(
      new RequestModel("tx", {}),
    );

    expect(response.errorCode).toBeUndefined();
    expect(response.data?.map((config) => config.key.getValue())).toEqual([
      "general.site_name",
      "monitoring.alerts.recipients",
    ]);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      "[CONFIGURATION] Row 2 left out of the list: Invalid configuration key format: 'LOG_LEVEL'. Must be dot-separated words (e.g. category.name).",
      "[CONFIGURATION] Row 3 left out of the list: Unknown configuration category: 'weird'.",
      "[CONFIGURATION] Row 4 left out of the list: Value for key 'app.size' must be a number.",
    ]);
  });
});
