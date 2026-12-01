import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

export function mapDomainErrorToHttpStatus(
  errorCode?: string | number | null,
  defaultSuccessCode = HttpStatusCodes.OK,
): number {
  if (!errorCode) return defaultSuccessCode;
  switch (errorCode) {
    case DomainErrorCodes.INVALID_INPUT:
    case DomainErrorCodes.PASSWORD_REUSED:
      return HttpStatusCodes.BAD_REQUEST;
    case DomainErrorCodes.ENTITY_NOT_FOUND:
      return HttpStatusCodes.NOT_FOUND;
    case DomainErrorCodes.UNAUTHORIZED_ACCESS:
      return HttpStatusCodes.UNAUTHORIZED;
    case DomainErrorCodes.FORBIDDEN:
      return HttpStatusCodes.FORBIDDEN;
    case DomainErrorCodes.TOO_MANY_REQUESTS:
      return HttpStatusCodes.TOO_MANY_REQUESTS;
    case DomainErrorCodes.SYSTEM_ERROR:
      return HttpStatusCodes.INTERNAL_SERVER_ERROR;
    case DomainErrorCodes.DUPLICATE_ENTITY:
    case DomainErrorCodes.CONFLICT:
      return HttpStatusCodes.CONFLICT;
    case DomainErrorCodes.MFA_REQUIRED:
      return HttpStatusCodes.FORBIDDEN;
    case DomainErrorCodes.UNAVAILABLE:
      return HttpStatusCodes.SERVICE_UNAVAILABLE;
    case DomainErrorCodes.NOT_IMPLEMENTED:
      return HttpStatusCodes.NOT_IMPLEMENTED;
    // A code outside the enumeration is a server bug, never a status (T-16)
    default:
      return HttpStatusCodes.INTERNAL_SERVER_ERROR;
  }
}
