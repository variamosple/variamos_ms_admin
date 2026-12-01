export enum DomainErrorCodes {
  INVALID_INPUT = "INVALID_INPUT",
  ENTITY_NOT_FOUND = "ENTITY_NOT_FOUND",
  UNAUTHORIZED_ACCESS = "UNAUTHORIZED_ACCESS",
  FORBIDDEN = "FORBIDDEN",
  SYSTEM_ERROR = "SYSTEM_ERROR",
  DUPLICATE_ENTITY = "DUPLICATE_ENTITY",
  // The entity changed in the meantime: read it again before retrying
  CONFLICT = "CONFLICT",
  MFA_REQUIRED = "MFA_REQUIRED",
  TOO_MANY_REQUESTS = "TOO_MANY_REQUESTS",
  UNAVAILABLE = "UNAVAILABLE",
  // A feature the API exposes but does not provide; retrying will not help
  NOT_IMPLEMENTED = "NOT_IMPLEMENTED",
  // A precise code, for a screen that reacts to this case (T-16)
  PASSWORD_REUSED = "PASSWORD_REUSED",
}
