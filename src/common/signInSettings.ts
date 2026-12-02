import { NodeEnvs } from "#src/common/misc.js";

/*
 * The settings of the session cookie and of the Google sign-in, checked
 * before the server starts (INF-03, AUTH-17). In production, a cookie
 * problem stops the server; elsewhere it is a warning. A message names the
 * variable and the rule, never the value.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest session cookie accepted: a month. */
export const COOKIE_MAX_AGE_MS = 30 * DAY_MS;

export interface SignInSettingsCheck {
  errors: string[];
  warnings: string[];
}

const isCookieLifetime = (value: string | undefined): boolean => {
  if (value === undefined || !/^\d+$/.test(value.trim())) return false;
  const ms = Number(value.trim());
  return ms > 0 && ms <= COOKIE_MAX_AGE_MS;
};

/**
 * Whether an interface is served over HTTPS: then the cookie must be
 * Secure. A local copy of the platform served over plain HTTP, such as the
 * development kit, cannot use a Secure cookie on every host.
 */
const servedOverHttps = (env: NodeJS.ProcessEnv): boolean =>
  (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .some((origin) => origin.trim().toLowerCase().startsWith("https://"));

/** The problems of the cookie and Google settings. */
export function checkSignInSettings(
  env: NodeJS.ProcessEnv,
  nodeEnv: string,
): SignInSettingsCheck {
  const production = nodeEnv === NodeEnvs.Production.valueOf();
  const errors: string[] = [];
  const warnings: string[] = [];
  const problems = production ? errors : warnings;

  const secure = env.SECURE_COOKIE;
  if (secure !== undefined && secure !== "true" && secure !== "false") {
    // Any other spelling is read as false
    problems.push(
      "SECURE_COOKIE is neither true nor false: it is read as false",
    );
  }
  if (production && secure !== "true" && servedOverHttps(env)) {
    errors.push(
      "SECURE_COOKIE is not true while an origin of CORS_ALLOWED_ORIGINS is https: the session cookie could travel unencrypted",
    );
  }
  if (!isCookieLifetime(env.COOKIE_EXP_IN_MS)) {
    problems.push(
      "COOKIE_EXP_IN_MS is not a whole number of milliseconds between 1 and 30 days",
    );
  }
  if (!env.GOOGLE_CLIENT_ID?.trim()) {
    warnings.push(
      "GOOGLE_CLIENT_ID is not set: sign-in with Google is refused",
    );
  }
  return { errors, warnings };
}
