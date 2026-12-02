import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  type ConfigurationValueType,
  type ExistingConfiguration,
  readConfigurationValue,
  refuseConfigurationUpdate,
} from "./ConfigurationUpdateRule.js";

const existing = (
  overrides: Partial<ExistingConfiguration>,
): ExistingConfiguration => ({
  isReadOnly: false,
  requiresMfa: false,
  isSecret: false,
  type: "string",
  category: "env",
  targetServices: ["vms_projects"],
  ...overrides,
});

// An update typed on the page of vms_projects
const update = (key: string, value: string) => ({
  serviceName: "vms_projects",
  key,
  value,
});

describe("refuseConfigurationUpdate", () => {
  it("allows a new key", () => {
    expect(refuseConfigurationUpdate(update("a.b", "1"), null)).toBeNull();
  });

  it("allows an ordinary update", () => {
    expect(
      refuseConfigurationUpdate(update("a.b", "1"), existing({})),
    ).toBeNull();
  });

  it("refuses a read-only key", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ isReadOnly: true }),
      ),
    ).toEqual({
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: "Configuration 'a.b' is read-only and cannot be updated.",
    });
  });

  it("refuses a key protected by MFA", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ requiresMfa: true }),
      )?.errorCode,
    ).toBe(DomainErrorCodes.MFA_REQUIRED);
  });

  it("refuses the mask as the new value of a secret", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "********"),
        existing({ isSecret: true }),
      )?.errorCode,
    ).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(
      refuseConfigurationUpdate(
        update("a.b", "new"),
        existing({ isSecret: true }),
      ),
    ).toBeNull();
  });

  it("refuses a value that does not match the key's type", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "ten"),
        existing({ type: "number" }),
      ),
    ).toEqual({
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: "Value for key 'a.b' must be a number.",
    });
  });
});

describe("refuseConfigurationUpdate keeps a service page to its keys (MET-07)", () => {
  it("refuses a key that targets other services only", () => {
    expect(
      refuseConfigurationUpdate(
        update("monitoring.alerts.recipients", "me@example.com"),
        existing({ targetServices: ["variamos_ms_admin"] }),
      ),
    ).toEqual({
      errorCode: DomainErrorCodes.FORBIDDEN,
      message:
        "Configuration 'monitoring.alerts.recipients' does not apply to the service 'vms_projects'.",
    });
  });

  it("allows a key of the service, or of all of them", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ targetServices: ["variamos_ms_admin", "vms_projects"] }),
      ),
    ).toBeNull();
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ targetServices: ["all"] }),
      ),
    ).toBeNull();
  });

  it("refuses a key whose category is not one of the list", () => {
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ category: "weird" }),
      ),
    ).toEqual({
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message:
        "Configuration 'a.b' has an unknown category and cannot be updated from a service page.",
    });
    expect(
      refuseConfigurationUpdate(
        update("a.b", "1"),
        existing({ category: "monitoring" }),
      ),
    ).toBeNull();
  });

  it.each(["security.password.min_length", "security.alerts.new_device.scope"])(
    "refuses the security setting %s, existing or not",
    (key) => {
      const refusal = {
        errorCode: DomainErrorCodes.FORBIDDEN,
        message: `Security setting '${key}' is changed on the configuration page only.`,
      };
      expect(refuseConfigurationUpdate(update(key, "12"), null)).toEqual(
        refusal,
      );
      expect(
        refuseConfigurationUpdate(
          update(key, "12"),
          existing({ targetServices: ["all"] }),
        ),
      ).toEqual(refusal);
    },
  );

  it.each(["LOG_LEVEL", "log_level", "a..b", "a.b."])(
    "refuses the new key %j, which the list of settings could not read",
    (key) => {
      expect(refuseConfigurationUpdate(update(key, "debug"), null)).toEqual({
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: `Invalid configuration key '${key}': dot-separated lowercase words (e.g. category.name).`,
      });
    },
  );
});

describe("refuseConfigurationUpdate on a key the code reads", () => {
  it("refuses a value the code would not use, existing key or not", () => {
    const key = "monitoring.alerts.failures_before_alert";
    const number = existing({ type: "number", targetServices: ["all"] });

    expect(refuseConfigurationUpdate(update(key, "1"), number)).toEqual({
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Configuration '${key}' expects a whole number of failed checks from 2 to 20.`,
    });
    expect(refuseConfigurationUpdate(update(key, "1"), null)).not.toBeNull();
    expect(refuseConfigurationUpdate(update(key, "3"), number)).toBeNull();
    expect(refuseConfigurationUpdate(update(key, "3"), null)).toBeNull();
  });
});

describe("readConfigurationValue", () => {
  it.each<[ConfigurationValueType, string, unknown]>([
    ["string", "8080", "8080"],
    ["string", "", ""],
    ["number", "15", 15],
    ["number", "1.5", 1.5],
    ["boolean", "true", true],
    ["boolean", "false", false],
    ["array", '["a","b"]', ["a", "b"]],
    ["object", '{"a":1}', { a: 1 }],
  ])("reads a %s from %j", (type, raw, expected) => {
    expect(readConfigurationValue(raw, type)).toEqual(expected);
  });

  it.each<[ConfigurationValueType, string]>([
    ["number", ""],
    ["number", " "],
    ["number", "ten"],
    ["number", "Infinity"],
    ["boolean", "yes"],
    ["boolean", "True"],
    ["array", "a,b"],
    ["array", "[1,2]"],
    ["array", '{"a":1}'],
    ["object", "[]"],
    ["object", "null"],
    ["object", "a=1"],
  ])("refuses a %s from %j", (type, raw) => {
    expect(readConfigurationValue(raw, type)).toBeUndefined();
  });
});
