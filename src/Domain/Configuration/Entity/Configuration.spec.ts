import { Configuration, ConfigurationKey } from "./Configuration.js";

describe("Configuration Key Value Object", () => {
  it("should create a valid key", () => {
    const key = new ConfigurationKey("security.password.min_length");
    expect(key.getValue()).toBe("security.password.min_length");
  });

  it("should throw error for empty key", () => {
    expect(() => new ConfigurationKey("")).toThrow(
      "Configuration key cannot be empty.",
    );
  });

  it("should throw error for invalid format key", () => {
    expect(() => new ConfigurationKey("security")).toThrow(
      "Invalid configuration key format",
    );
    expect(() => new ConfigurationKey("security-password")).toThrow(
      "Invalid configuration key format",
    );
  });
});

describe("Configuration Entity Invariants", () => {
  const validKey = new ConfigurationKey("general.site_name");

  it("should build a valid configuration", () => {
    const config = Configuration.builder()
      .setKey(validKey)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setTargetServices(["all"])
      .build();

    expect(config.key.getValue()).toBe("general.site_name");
    expect(config.value).toBe("VariaMos");
    expect(config.type).toBe("string");
    expect(config.category).toBe("general");
    expect(config.targetServices).toEqual(["all"]);
  });

  it("should test all builder getters", () => {
    const builder = Configuration.builder()
      .setId(1)
      .setKey(validKey)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setRequiresMfa(true)
      .setIsSecret(true)
      .setEnvironmentScope("production")
      .setIsReadOnly(true)
      .setTargetServices(["all"])
      .setDescription("Desc")
      .setUpdatedBy("user")
      .setCreatedAt(new Date())
      .setUpdatedAt(new Date());

    expect(builder.getId()).toBe(1);
    expect(builder.getKey()).toBe(validKey);
    expect(builder.getValue()).toBe("VariaMos");
    expect(builder.getType()).toBe("string");
    expect(builder.getCategory()).toBe("general");
    expect(builder.getRequiresMfa()).toBe(true);
    expect(builder.getIsSecret()).toBe(true);
    expect(builder.getEnvironmentScope()).toBe("production");
    expect(builder.getIsReadOnly()).toBe(true);
    expect(builder.getTargetServices()).toEqual(["all"]);
    expect(builder.getDescription()).toBe("Desc");
    expect(builder.getUpdatedBy()).toBe("user");
    expect(builder.getCreatedAt()).toBeDefined();
    expect(builder.getUpdatedAt()).toBeDefined();
  });

  it("should throw error when building without key", () => {
    expect(() => {
      Configuration.builder()
        .setValue("val")
        .setType("string")
        .setCategory("general")
        .build();
    }).toThrow("Configuration key is required.");
  });

  it("should throw error for null/undefined value", () => {
    expect(() => {
      new Configuration({
        id: 1,
        key: validKey,
        // @ts-expect-error - Testing null value validation
        value: null,
        type: "string",
        category: "general",
        requiresMfa: false,
        isSecret: false,
        environmentScope: "all",
        isReadOnly: false,
        targetServices: ["all"],
      });
    }).toThrow("Configuration value cannot be null or undefined.");
  });

  it("should throw error for missing type", () => {
    expect(() => {
      new Configuration({
        id: 1,
        key: validKey,
        value: "val",
        // @ts-expect-error - Testing null type validation
        type: null,
        category: "general",
        requiresMfa: false,
        isSecret: false,
        environmentScope: "all",
        isReadOnly: false,
        targetServices: ["all"],
      });
    }).toThrow("Configuration type is required.");
  });

  it("should throw error for missing category", () => {
    expect(() => {
      new Configuration({
        id: 1,
        key: validKey,
        value: "val",
        type: "string",
        // @ts-expect-error - Testing null category validation
        category: null,
        requiresMfa: false,
        isSecret: false,
        environmentScope: "all",
        isReadOnly: false,
        targetServices: ["all"],
      });
    }).toThrow("Configuration category is required.");
  });

  it("should throw error for empty target services", () => {
    expect(() => {
      new Configuration({
        id: 1,
        key: validKey,
        value: "val",
        type: "string",
        category: "general",
        requiresMfa: false,
        isSecret: false,
        environmentScope: "all",
        isReadOnly: false,
        targetServices: [],
      });
    }).toThrow("At least one target service is required.");
  });

  it("should enforce type validation matching type property", () => {
    // Expected boolean, got string
    expect(() => {
      Configuration.builder()
        .setKey(validKey)
        .setValue("true")
        .setType("boolean")
        .setCategory("general")
        .setTargetServices(["all"])
        .build();
    }).toThrow("must be a boolean");

    // Expected number, got string
    expect(() => {
      Configuration.builder()
        .setKey(validKey)
        .setValue("12")
        .setType("number")
        .setCategory("general")
        .setTargetServices(["all"])
        .build();
    }).toThrow("must be a number");

    // Expected array, got string
    expect(() => {
      Configuration.builder()
        .setKey(validKey)
        .setValue("val")
        .setType("array")
        .setCategory("general")
        .setTargetServices(["all"])
        .build();
    }).toThrow("must be an array");

    // Expected object, got string
    expect(() => {
      Configuration.builder()
        .setKey(validKey)
        .setValue("val")
        .setType("object")
        .setCategory("general")
        .setTargetServices(["all"])
        .build();
    }).toThrow("must be an object");
  });

  it("should prevent updating value if configuration is read-only", () => {
    const config = Configuration.builder()
      .setKey(validKey)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setTargetServices(["all"])
      .setIsReadOnly(true)
      .build();

    expect(() => config.updateValue("NewName", "admin")).toThrow(
      "is read-only",
    );
  });

  it("should allow updating value and set updatedBy metadata", () => {
    const config = Configuration.builder()
      .setKey(validKey)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setTargetServices(["all"])
      .build();

    config.updateValue("NewName", "admin123");
    expect(config.value).toBe("NewName");
    expect(config.updatedBy).toBe("admin123");
    expect(config.updatedAt).toBeDefined();
  });

  it("checks a new value without changing anything (EV-115 lot B)", () => {
    const config = Configuration.builder()
      .setKey(validKey)
      .setValue(8)
      .setType("number")
      .setCategory("security")
      .setTargetServices(["all"])
      .build();

    expect(() => config.checkNewValue(12)).not.toThrow();
    expect(() => config.checkNewValue("12")).toThrow();
    expect(config.value).toBe(8);
    expect(config.updatedBy).toBeUndefined();
    expect(config.updatedAt).toBeUndefined();
  });

  it("refuses a missing value as a value of another type", () => {
    const config = Configuration.builder()
      .setKey(validKey)
      .setValue(8)
      .setType("number")
      .setCategory("security")
      .setTargetServices(["all"])
      .build();

    expect(() => config.checkNewValue(undefined)).toThrow(
      `Value for key '${validKey.getValue()}' must be a number.`,
    );
    expect(() => config.updateValue(undefined, "admin123")).toThrow(
      "must be a number.",
    );
    expect(config.value).toBe(8);
    expect(config.updatedBy).toBeUndefined();
  });

  it("should mask values if it is a secret", () => {
    const secretConfig = Configuration.builder()
      .setKey(new ConfigurationKey("notification.smtp.password"))
      .setValue("secret-password")
      .setType("string")
      .setCategory("notification")
      .setTargetServices(["variamos_ms_notifications"])
      .setIsSecret(true)
      .build();

    expect(secretConfig.getDisplayValue()).toBe("********");

    const nonSecretConfig = Configuration.builder()
      .setKey(validKey)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setTargetServices(["all"])
      .setIsSecret(false)
      .build();

    expect(nonSecretConfig.getDisplayValue()).toBe("VariaMos");
  });

  describe("secret mask sent back by a client", () => {
    const secretConfig = () =>
      Configuration.builder()
        .setKey(new ConfigurationKey("notification.smtp.password"))
        .setValue("secret-password")
        .setType("string")
        .setCategory("notification")
        .setTargetServices(["variamos_ms_notifications"])
        .setIsSecret(true)
        .build();

    it.each(["********", "••••••••"])(
      "refuses %j as the new value of a secret and keeps the secret",
      (mask) => {
        const config = secretConfig();

        expect(() => config.updateValue(mask, "admin123")).toThrow(
          "Enter a new value for the secret configuration 'notification.smtp.password'.",
        );
        expect(config.value).toBe("secret-password");
      },
    );

    it("loads an unreadable secret as the mask, whatever its type", () => {
      const config = Configuration.builder()
        .setKey(new ConfigurationKey("notification.smtp.port"))
        .setValue("********")
        .setType("number")
        .setCategory("notification")
        .setTargetServices(["variamos_ms_notifications"])
        .setIsSecret(true)
        .build();

      expect(config.getDisplayValue()).toBe("********");
      expect(() => config.updateValue("********", "admin123")).toThrow(
        "Enter a new value",
      );
    });

    it("accepts a new secret value", () => {
      const config = secretConfig();

      config.updateValue("new-password", "admin123");

      expect(config.value).toBe("new-password");
    });

    it("accepts the mask text for a non-secret value", () => {
      const config = Configuration.builder()
        .setKey(validKey)
        .setValue("VariaMos")
        .setType("string")
        .setCategory("general")
        .setTargetServices(["all"])
        .setIsSecret(false)
        .build();

      config.updateValue("********", "admin123");

      expect(config.value).toBe("********");
    });
  });
});

describe("Configuration rules and bounds (TST-BACK-07)", () => {
  const key = new ConfigurationKey("general.site_name");
  const builderOf = () =>
    Configuration.builder()
      .setKey(key)
      .setValue("VariaMos")
      .setType("string")
      .setCategory("general")
      .setTargetServices(["all"]);

  it.each(["Security.password", "-security.password", " security.password"])(
    "refuses the key %j, which only ends like a key",
    (value) => {
      expect(() => new ConfigurationKey(value)).toThrow(
        "Invalid configuration key format",
      );
    },
  );

  it("refuses a null value even for an object setting", () => {
    expect(
      () =>
        new Configuration({
          key,
          // @ts-expect-error - typeof null is "object": the guard refuses it
          value: null,
          type: "object",
          category: "general",
          requiresMfa: false,
          isSecret: false,
          environmentScope: "all",
          isReadOnly: false,
          targetServices: ["all"],
        }),
    ).toThrow("Configuration value cannot be null or undefined.");
  });

  it("refuses an unknown category", () => {
    expect(() =>
      builderOf()
        .setCategory("weather" as unknown as "general")
        .build(),
    ).toThrow("Unknown configuration category: 'weather'.");
  });

  it("accepts an object value for an object setting, not an array", () => {
    expect(
      builderOf().setType("object").setValue({ theme: "dark" }).build().value,
    ).toEqual({ theme: "dark" });
    expect(() =>
      builderOf().setType("object").setValue(["dark"]).build(),
    ).toThrow("must be an object");
  });

  it("checks the type of a mask stored for a setting that is not secret", () => {
    expect(() =>
      builderOf()
        .setType("number")
        .setValue("********")
        .setIsSecret(false)
        .build(),
    ).toThrow("must be a number");
  });

  it("needs a target service when the builder is given none", () => {
    expect(() =>
      Configuration.builder().setKey(key).setCategory("general").build(),
    ).toThrow("At least one target service is required.");
  });

  it("builds an empty text setting of the general category by default", () => {
    const config = Configuration.builder()
      .setKey(key)
      .setTargetServices(["all"])
      .build();

    expect(config.value).toBe("");
    expect(config.type).toBe("string");
    expect(config.category).toBe("general");
  });
});
