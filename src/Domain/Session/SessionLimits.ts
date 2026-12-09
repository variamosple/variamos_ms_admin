/**
 * How long a session may last, and when it is cut (EV-163, ADR-0139). Times
 * are in whole seconds since the epoch, as in a session token.
 */

/** A session ends 7 days after its sign-in, however often it is renewed. */
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** The time in whole seconds since the epoch, as a token carries it. */
export const epochSecondsOf = (ms: number): number => Math.floor(ms / 1000);

/** What a session token says of its start. */
export interface SessionTimes {
  /** The original sign-in (variamos-security 0.3.0 and later). */
  auth_time?: number;
  /** The last renewal. */
  iat?: number;
}

/**
 * When the session started: its sign-in, or, for a token issued before
 * auth_time, its last renewal, the earliest time known.
 */
export const sessionStartOf = (token: SessionTimes): number | undefined =>
  token.auth_time ?? token.iat;

/**
 * Whether the session has outlived its maximum age. A token without
 * auth_time, issued before it, is not: it gets one when it is renewed, so
 * nobody is signed out by the deployment.
 */
export const isPastMaxAge = (
  authTimeSeconds: number | undefined,
  now = Date.now(),
): boolean =>
  authTimeSeconds !== undefined &&
  now > (authTimeSeconds + SESSION_MAX_AGE_SECONDS) * 1000;

/**
 * Whether the cutoff of the account ends a session that started at
 * `startSeconds`. A session of the same second as the cutoff is kept: the
 * browser that changed its own password gets a token of that second.
 */
export const isCutOff = (
  startSeconds: number | undefined,
  cutoffSeconds: number | null,
): boolean =>
  cutoffSeconds !== null &&
  (startSeconds === undefined || startSeconds < cutoffSeconds);
