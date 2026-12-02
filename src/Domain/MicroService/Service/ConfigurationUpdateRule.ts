import { isSecuritySetting } from "#src/Domain/AccessControl/ProtectedRoles.js";
import { refusalOfConfigurationValue } from "#src/Domain/Configuration/Entity/AppliedConfigurationKeys.js";
import {
  type ConfigurationValue,
  isConfigurationCategory,
  isConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { isSecretMask } from "#src/Domain/Core/Secret/SecretMask.js";

export type ConfigurationValueType =
  | "boolean"
  | "string"
  | "number"
  | "array"
  | "object";

export interface ExistingConfiguration {
  isReadOnly: boolean;
  requiresMfa: boolean;
  isSecret: boolean;
  type: ConfigurationValueType;
  /** As stored: a row may hold a category outside the list. */
  category: string;
  targetServices: string[];
}

/** A value typed on the page of a service for one of its keys. */
export interface ServiceConfigurationUpdate {
  serviceName: string;
  key: string;
  value: string;
}

export interface ConfigurationUpdateRefusal {
  errorCode: DomainErrorCodes;
  message: string;
}

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads the text typed on the micro-service page as a value of the key's
 * type, as the configuration API stores it (EV-70). A string is kept as
 * typed, so "8080" stays a string for a string key. Returns undefined when
 * the text is not a value of that type.
 */
export function readConfigurationValue(
  raw: string,
  type: ConfigurationValueType,
): ConfigurationValue | undefined {
  switch (type) {
    case "string":
      return raw;
    case "number": {
      const value = Number(raw);
      return raw.trim() !== "" && Number.isFinite(value) ? value : undefined;
    }
    case "boolean":
      if (raw === "true") return true;
      if (raw === "false") return false;
      return undefined;
    case "array": {
      const value = parseJson(raw);
      return Array.isArray(value) &&
        value.every((v): v is string => typeof v === "string")
        ? value
        : undefined;
    }
    case "object": {
      const value = parseJson(raw);
      return isRecord(value) ? value : undefined;
    }
  }
}

/**
 * Rules applied when a configuration is updated from the micro-service page.
 * They match those of the configuration API (read-only, MFA, secret mask,
 * value type, value the code would not use); that page has no MFA step, so
 * MFA-protected keys are refused there. The page only reaches the keys of
 * its service (MET-07): a key that targets neither the service nor all of
 * them, or whose category is not one of the list, is changed on the
 * configuration page; so is a security setting, kept to the top level
 * (ADR-0094). A new key must have the format of the configuration page, or
 * it would fail the list of all settings. Returns null when the update is
 * allowed.
 */
export function refuseConfigurationUpdate(
  update: ServiceConfigurationUpdate,
  existing: ExistingConfiguration | null,
): ConfigurationUpdateRefusal | null {
  const { serviceName, key, value } = update;
  if (isSecuritySetting(key)) {
    return {
      errorCode: DomainErrorCodes.FORBIDDEN,
      message: `Security setting '${key}' is changed on the configuration page only.`,
    };
  }
  if (!existing) {
    if (!isConfigurationKey(key)) {
      return {
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: `Invalid configuration key '${key}': dot-separated lowercase words (e.g. category.name).`,
      };
    }
    return outOfRange(key, parseJson(value) ?? value);
  }
  if (!isConfigurationCategory(existing.category)) {
    return {
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Configuration '${key}' has an unknown category and cannot be updated from a service page.`,
    };
  }
  if (
    !existing.targetServices.includes(serviceName) &&
    !existing.targetServices.includes(ALL_SERVICES)
  ) {
    return {
      errorCode: DomainErrorCodes.FORBIDDEN,
      message: `Configuration '${key}' does not apply to the service '${serviceName}'.`,
    };
  }
  return refuseValue(key, value, existing);
}

// The target of a key every service reads
const ALL_SERVICES = "all";

/** The rules on the value of a key of the service. */
function refuseValue(
  key: string,
  value: string,
  existing: ExistingConfiguration,
): ConfigurationUpdateRefusal | null {
  if (existing.isReadOnly) {
    return {
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Configuration '${key}' is read-only and cannot be updated.`,
    };
  }
  if (existing.requiresMfa) {
    return {
      errorCode: DomainErrorCodes.MFA_REQUIRED,
      message: `Updating configuration '${key}' requires MFA validation: use the configuration page.`,
    };
  }
  if (existing.isSecret && isSecretMask(value)) {
    return {
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Enter a new value for the secret configuration '${key}'.`,
    };
  }
  const typed = readConfigurationValue(value, existing.type);
  if (typed === undefined) {
    return {
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Value for key '${key}' must be ${VALUE_TYPE_NAMES[existing.type]}.`,
    };
  }
  return outOfRange(key, typed);
}

/** The refusal of a value the code reading the key would not use (EV-18). */
const outOfRange = (
  key: string,
  value: unknown,
): ConfigurationUpdateRefusal | null => {
  const message = refusalOfConfigurationValue(key, value);
  return message
    ? { errorCode: DomainErrorCodes.INVALID_INPUT, message }
    : null;
};

const VALUE_TYPE_NAMES: Record<ConfigurationValueType, string> = {
  boolean: "true or false",
  string: "a string",
  number: "a number",
  array: "a JSON array of strings",
  object: "a JSON object",
};
