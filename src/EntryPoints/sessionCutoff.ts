import { bearerToken, validateToken } from "@variamosple/variamos-security";
import type { RequestHandler, Response } from "express";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { isCutOff, sessionStartOf } from "#src/Domain/Session/SessionLimits.js";

// Set on the answer when a token of the request was cut: session-info tells
// the browser that its session has ended, not that it expired
const SESSION_ENDED_LOCAL = "sessionEnded";

/** Whether the guard took a cut token out of this request. */
export const isSessionEnded = (res: Response): boolean =>
  res.locals[SESSION_ENDED_LOCAL] === true;

const isGuest = (roles: string[] | undefined): boolean =>
  roles?.some((role) => role.toLowerCase() === "guest") ?? false;

type Cutoffs = Pick<ISessionCutoffRepository, "cutoffOf">;

/**
 * Whether the token is a session of an account cut since it signed in. A
 * token that is not a valid session is left to the guards; guests have no
 * account, so no cutoff (only the maximum age applies to them).
 */
export const isCutSession = async (
  cutoffs: Cutoffs,
  token: string,
): Promise<boolean> => {
  if (!token) return false;
  const validation = await validateToken(token);
  const session = validation.data;
  if (validation.errorCode || !session?.sub || isGuest(session.roles)) {
    return false;
  }
  return isCutOff(sessionStartOf(session), await cutoffs.cutoffOf(session.sub));
};

/**
 * Takes out of the request a session token signed in before the cutoff of
 * its account (EV-163, ADR-0139): the routes behind then see no session,
 * and those that need one answer 401, as without a cookie. The routes open
 * to everyone (sign-in, sign-out, reset) still work with a stale cookie.
 * Mount it before the routers. A failed read fails the request (500): a
 * cut session is never let through, and nobody is signed out by a fault.
 */
export function sessionCutoff(cutoffs: Cutoffs): RequestHandler {
  return async (req, res, next) => {
    try {
      const cookie: unknown = req.cookies?.authToken;
      const cookieCut =
        typeof cookie === "string" && (await isCutSession(cutoffs, cookie));
      if (cookieCut) {
        req.cookies.authToken = undefined;
        res.locals[SESSION_ENDED_LOCAL] = true;
      }
      // The same token in both places is read once
      const header = bearerToken(req.headers.authorization);
      const headerCut =
        header === cookie ? cookieCut : await isCutSession(cutoffs, header);
      if (headerCut) {
        req.headers.authorization = undefined;
        res.locals[SESSION_ENDED_LOCAL] = true;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
