/**
 * Message of a caught value. A `catch` receives `unknown`: a library may
 * throw a string or a plain object, which has no `message`.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Name of a caught value, for logs that must not carry the message (a
 * Sequelize message can hold the SQL text or rejected values).
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,32}$/;

function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return undefined;
  }
  const raw = value.code;
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const text = String(raw);
  return SAFE_ERROR_CODE.test(text) ? text : undefined;
}

/**
 * Safe error summary for logs that must never expose SQL text, bound
 * parameters, rejected values, emails or secrets: error name plus an optional
 * database or system error code.
 */
export function safeErrorSummary(error: unknown): string {
  if (!(error instanceof Error)) {
    return `Non-error value thrown (${typeof error})`;
  }
  const code =
    codeOf(error) ?? ("parent" in error ? codeOf(error.parent) : undefined);
  return code ? `${error.name} (code: ${code})` : error.name;
}
