import { isSecuritySetting } from "#src/Domain/AccessControl/ProtectedRoles.js";
import { refusalOfConfigurationValue } from "#src/Domain/Configuration/Entity/AppliedConfigurationKeys.js";
import {
  type ConfigurationValue,
  isConfigurationCategory,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

export type ConfigurationValueType =
  "boolean" | "string" | "number" | "array" | "object";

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
 * type, as the configuration API stores it. A string is kept as typed, so
 * "8080" stays a string for a string key. Returns undefined when the text
 * is not a value of that type.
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
 * Only existing, non-secret, non-security keys belonging to the service (or
 * all services) may be updated here; creating new keys or changing secrets
 * and security settings is restricted to the configuration page.
 * Returns null when the update is allowed.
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
    return {
      errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
      message: `Configuration '${key}' does not exist: create new keys on the configuration page.`,
    };
  }
  if (existing.isSecret) {
    return {
      errorCode: DomainErrorCodes.FORBIDDEN,
      message: `Secret configuration '${key}' can only be changed on the configuration page.`,
    };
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
  const parsedValue = readConfigurationValue(value, existing.type);
  if (parsedValue === undefined) {
    return {
      errorCode: DomainErrorCodes.INVALID_INPUT,
      message: `Value for key '${key}' must be a ${existing.type}.`,
    };
  }
  return outOfRange(key, parsedValue);
}

function outOfRange(
  key: string,
  value: unknown,
): ConfigurationUpdateRefusal | null {
  const refusal = refusalOfConfigurationValue(key, value);
  return refusal
    ? { errorCode: DomainErrorCodes.INVALID_INPUT, message: refusal }
    : null;
}
