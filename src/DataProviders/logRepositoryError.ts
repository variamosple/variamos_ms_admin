import logger from "#src/common/logger.js";
import { safeErrorSummary } from "#src/Domain/Core/Error/errorMessage.js";

/**
 * Logs a repository failure with its operation context, error name and safe
 * error code, without ever printing SQL text, bound parameters or rejected
 * values.
 */
export function logRepositoryError(context: string, error: unknown): void {
  logger.err(`${context}: ${safeErrorSummary(error)}`);
}
