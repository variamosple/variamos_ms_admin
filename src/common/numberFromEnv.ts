import logger from "#src/common/logger.js";

/**
 * A number read from the environment (EV-75 lot 4). An absent variable takes
 * the default without a word. An empty, blank or non-numeric value takes it
 * too, and a warning names the variable (ADR-0060): `Number("")` is 0, which
 * would turn an empty SMTP_PORT or BCRYPT_SALT_ROUNDS into 0. The value
 * itself is never written to the log.
 */
export function numberFromEnv(
  name: string,
  value: string | undefined,
  fallback: number,
) {
  if (value === undefined) return fallback;
  const parsed = value.trim() === "" ? Number.NaN : Number(value);
  if (Number.isFinite(parsed)) return parsed;
  logger.warn(`${name} is set but is not a number: ${fallback} is used`);
  return fallback;
}
