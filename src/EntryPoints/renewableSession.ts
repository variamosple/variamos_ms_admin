import {
  getToken,
  isSessionExpired,
  sessionInfoToSessionUser,
} from "@variamosple/variamos-security";
import type { RequestHandler } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  isPastMaxAge,
  type SessionTimes,
} from "#src/Domain/Session/SessionLimits.js";
import { isSessionEnded, validateRequestToken } from "./sessionCutoff.js";

/**
 * Whether session-info may still refresh an expired session: within the
 * lifetime of its cookie, counted from when the token was issued.
 */
export const canRenewSession = (
  issuedAtSeconds: number | undefined,
  cookieMaxAgeMs: number,
  now = Date.now(),
): boolean =>
  issuedAtSeconds !== undefined &&
  now <= issuedAtSeconds * 1000 + cookieMaxAgeMs;

/**
 * Why a session ends, as session-info and this guard tell the browser in
 * `data.reason` of a 401 (EV-163):
 * - "session-expired": not renewed within the lifetime of its cookie;
 * - "session-too-old": signed in more than 7 days ago (ADR-0139);
 * - "session-ended": cut by a password change, a closed account, a second
 *   factor turned off, or "Sign out everywhere".
 */
export type SessionEndReason =
  "session-expired" | "session-too-old" | "session-ended";

/**
 * Why session-info may not refresh an expired session, or null when it
 * may: within the lifetime of its cookie since its last renewal, and within
 * the maximum age since its sign-in.
 */
export const renewalRefusalOf = (
  session: SessionTimes,
  cookieMaxAgeMs: number,
  now = Date.now(),
): SessionEndReason | null => {
  if (!canRenewSession(session.iat, cookieMaxAgeMs, now)) {
    return "session-expired";
  }
  return isPastMaxAge(session.auth_time, now) ? "session-too-old" : null;
};

/** The messages of the 401 that ends a session, by reason. */
const SESSION_END_MESSAGES: Record<SessionEndReason, string> = {
  "session-expired": "Your session has expired, please log in again.",
  "session-too-old": "Your session has expired, please log in again.",
  "session-ended": "Your session has ended, please log in again.",
};

/** The body of the 401 that ends a session: its reason in data.reason. */
export const sessionEndBody = (
  transactionId: string,
  reason: SessionEndReason,
): ResponseModel<{ reason: SessionEndReason }> =>
  new ResponseModel(transactionId, {
    errorCode: DomainErrorCodes.UNAUTHORIZED_ACCESS,
    message: SESSION_END_MESSAGES[reason],
    data: { reason },
  });

/**
 * Like isAuthenticated, but also lets through a session that session-info
 * would refresh: a signed token, expired since less than its cookie lives,
 * signed in less than 7 days ago, and not cut (sessionCutoff, before it).
 * The browser refreshes its session once a minute only, so a route called
 * in between would refuse a session that is about to be renewed (ADM-N19).
 * A route behind it must read the account again, as session-info does.
 */
export function renewableSession(cookieMaxAgeMs: number): RequestHandler {
  const refuse = (res: Parameters<RequestHandler>[1], message: string) => {
    res
      .status(HttpStatusCodes.UNAUTHORIZED)
      .json(
        new ResponseModel("session").withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          message,
        ),
      );
  };
  return async (req, res, next) => {
    try {
      const validation = await validateRequestToken(req, getToken(req));
      const session = validation.data;
      if (isSessionEnded(res)) {
        res
          .status(HttpStatusCodes.UNAUTHORIZED)
          .json(sessionEndBody("session", "session-ended"));
        return;
      }
      if (validation.errorCode || !session) {
        refuse(res, "A valid session is required.");
        return;
      }
      const refusal = isSessionExpired(session.exp)
        ? renewalRefusalOf(session, cookieMaxAgeMs)
        : null;
      if (refusal) {
        res
          .status(HttpStatusCodes.UNAUTHORIZED)
          .json(sessionEndBody("session", refusal));
        return;
      }
      req.user = sessionInfoToSessionUser(session);
      next();
    } catch {
      refuse(res, "A valid session is required.");
    }
  };
}
