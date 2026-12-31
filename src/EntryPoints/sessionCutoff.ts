import {
  bearerToken,
  type ResponseModel as SecurityResponseModel,
  type SessionInfo,
  validateToken,
} from "@variamosple/variamos-security";
import type { Request, RequestHandler, Response } from "express";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { isCutOff, sessionStartOf } from "#src/Domain/Session/SessionLimits.js";

// Set on the answer when a token of the request was cut: session-info tells
// the browser that its session has ended, not that it expired
const SESSION_ENDED_LOCAL = "sessionEnded";

type TokenValidation = SecurityResponseModel<SessionInfo>;

interface VerifiedTokenCache {
  readonly byToken: Map<string, TokenValidation>;
}

// Verified JWT results attached to an HTTP request so downstream handlers
// (session-info, renewableSession, sessionKeeper) reuse the RS256 check
// already performed by sessionCutoff instead of verifying the same token twice.
const verifiedTokensByRequest = new WeakMap<Request, VerifiedTokenCache>();

/** Whether the guard took a cut token out of this request. */
export const isSessionEnded = (res: Response): boolean =>
  res.locals[SESSION_ENDED_LOCAL] === true;

const isGuest = (roles: string[] | undefined): boolean =>
  roles?.some((role) => role.toLowerCase() === "guest") ?? false;

type Cutoffs = Pick<ISessionCutoffRepository, "cutoffOf">;

/**
 * Validates `token`, reusing the RS256 verification performed by
 * `sessionCutoff` on the same HTTP request when present.
 */
export const validateRequestToken = async (
  req: Request,
  token: string,
): Promise<TokenValidation> => {
  if (!token) return validateToken(token);
  const cache = verifiedTokensByRequest.get(req);
  if (!cache) return validateToken(token);
  const existing: TokenValidation | undefined = cache.byToken.get(token);
  if (existing !== undefined) return existing;
  const validation: TokenValidation = await validateToken(token);
  cache.byToken.set(token, validation);
  return validation;
};

const forgetRequestToken = (req: Request, token: string): void => {
  verifiedTokensByRequest.get(req)?.byToken.delete(token);
};

const isCutValidation = async (
  cutoffs: Cutoffs,
  validation: TokenValidation,
): Promise<boolean> => {
  const session = validation.data;
  if (validation.errorCode || !session?.sub || isGuest(session.roles)) {
    return false;
  }
  return isCutOff(sessionStartOf(session), await cutoffs.cutoffOf(session.sub));
};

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
  return isCutValidation(cutoffs, await validateToken(token));
};

const isCutRequestToken = async (
  cutoffs: Cutoffs,
  req: Request,
  token: string,
): Promise<boolean> => {
  if (!token) return false;
  const validation = await validateRequestToken(req, token);
  const cut = await isCutValidation(cutoffs, validation);
  if (cut) forgetRequestToken(req, token);
  return cut;
};

/**
 * Takes out of the request a session token signed in before the cutoff of
 * its account: the routes behind then see no session, and those that need one
 * answer 401, as without a cookie. The routes open to everyone (sign-in,
 * sign-out, reset) still work with a stale cookie. Mount it before the
 * routers. A failed read fails the request (500): a cut session is never let
 * through, and nobody is signed out by a fault.
 */
export function sessionCutoff(cutoffs: Cutoffs): RequestHandler {
  return async (req, res, next) => {
    try {
      verifiedTokensByRequest.set(req, {
        byToken: new Map<string, TokenValidation>(),
      });
      const cookie: unknown = req.cookies?.authToken;
      const cookieCut =
        typeof cookie === "string" &&
        (await isCutRequestToken(cutoffs, req, cookie));
      if (cookieCut) {
        req.cookies.authToken = undefined;
        res.locals[SESSION_ENDED_LOCAL] = true;
      }
      // The same token in both places is read once
      const header = bearerToken(req.headers.authorization);
      const headerCut =
        header === cookie
          ? cookieCut
          : await isCutRequestToken(cutoffs, req, header);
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
