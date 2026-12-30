import { getToken } from "@variamosple/variamos-security";
import type { CookieOptions, Request, Response } from "express";
import { describeError } from "#src/common/describeError.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { audienceHostOf } from "./AuthSessionRoutes.js";
import { sessionUserOf } from "./authContext.js";
import { validateRequestToken } from "./sessionCutoff.js";
import { createSessionJwt } from "./sessionToken.js";

/**
 * Gives the browser of the request a new session token, once its owner has
 * cut the sessions of the account (EV-163, ADR-0139): changing one's own
 * password or turning off one's own second factor ends the other sessions,
 * not this one. True when the cookie was set.
 */
export type SessionKeeper = (req: Request, res: Response) => Promise<boolean>;

export interface SessionKeeperDependencies {
  userQueryUseCase: Pick<UserQueryUseCase, "sessionUser">;
  cookieOptions: () => CookieOptions;
}

/**
 * The new token is a new sign-in (auth_time now): the owner has just given
 * the password or the second factor. It is of this second or a later one,
 * so the cutoff just written does not end it. The account is read again,
 * as at a renewal. When the token cannot be made, the browser signs in
 * again at its next request: the change itself is done.
 */
export function sessionKeeper(deps: SessionKeeperDependencies): SessionKeeper {
  return async (req, res) => {
    try {
      const validation = await validateRequestToken(req, getToken(req));
      const session = validation.data;
      if (validation.errorCode || !session?.sub) return false;
      const account = await deps.userQueryUseCase.sessionUser(
        new RequestModel("keepSession", session.sub),
      );
      if (account.errorCode || !account.data) return false;
      const token = await createSessionJwt(
        sessionUserOf(account.data),
        audienceHostOf(session.aud),
      );
      res.cookie("authToken", token, deps.cookieOptions());
      return true;
    } catch (error) {
      logger.warn(
        `[SESSION] The session of this browser could not be kept: ${describeError(error)}`,
      );
      return false;
    }
  };
}
