import {
  getToken,
  hasPermissions,
  isSessionExpired,
  type SessionUser,
  sessionInfoToSessionUser,
  validateToken,
} from "@variamosple/variamos-security";
import type { Request, RequestHandler, Response, Router } from "express";
import { isAllowedOrigin } from "#src/common/allowedOrigins.js";
import { describeError } from "#src/common/describeError.js";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { isLocalDevOrigin } from "#src/common/localDevOrigins.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { signedInUser } from "./actor.js";
import { AUTH_ROUTE, type AuthContext, sessionUserOf } from "./authContext.js";
import { redirectBody } from "./authRequestBodies.js";
import { isAllowedRedirect, withLocalDevToken } from "./authWeb.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import {
  renewalRefusalOf,
  type SessionEndReason,
  sessionEndBody,
} from "./renewableSession.js";
import { readBody } from "./requestBody.js";
import { isSessionEnded } from "./sessionCutoff.js";
import { createSessionJwt } from "./sessionToken.js";

/**
 * Body of GET /auth/session-info: an HTTP shape, not a domain entity. The
 * token stays in the httpOnly cookie, out of reach of the page's scripts
 * (EV-117); only a local interface allowed by AUTH_LOCAL_DEV_ORIGINS receives
 * the refreshed one here, for a while, since it cannot read that cookie.
 */
interface SessionInfoResponse {
  user: SessionUser | null;
  authToken?: string;
  redirect?: string;
}

/**
 * The host a session token was issued for. Its audience is the list
 * ["variamos-platform", host] (variamos-security 0.0.17 and later), or that
 * host alone for a token issued before.
 */
export const audienceHostOf = (aud: unknown): string | undefined => {
  const entries = Array.isArray(aud) ? aud : [aud];
  return entries.find(
    (entry): entry is string =>
      typeof entry === "string" && entry !== "variamos-platform",
  );
};

// The answer to a session that cannot be refreshed: sign in again, with
// the reason in data.reason (EV-163)
const sessionEnds = (res: Response, reason: SessionEndReason) => {
  res
    .status(HttpStatusCodes.UNAUTHORIZED)
    .json(sessionEndBody("getSessionInfo", reason));
};

/** The account of a session read again; null when it is gone or closed. */
const reloadSessionUser = async (
  ctx: AuthContext,
  sub: string | undefined,
  tokenRoles: string[] | undefined,
): Promise<SessionUser | null> => {
  const { userAuthUseCase, userQueryUseCase } = ctx;
  const isGuest =
    tokenRoles?.some((role: string) => role.toLowerCase() === "guest") ?? false;
  const request = new RequestModel<string>("getSessionInfo", sub);
  const refreshedUser = isGuest
    ? await userAuthUseCase.getGuestData(request)
    : await userQueryUseCase.sessionUser(request);
  if (refreshedUser.errorCode || !refreshedUser.data) return null;
  return sessionUserOf(refreshedUser.data);
};

type SessionToken = NonNullable<
  Awaited<ReturnType<typeof validateToken>>["data"]
>;

/**
 * Refreshes an expired session until the cookie's own age, and up to 7 days
 * after its sign-in (ADR-0139): the account is read again, then a new token
 * is signed for the same host. A closed or missing account signs in again.
 */
const renewSession = async (
  ctx: AuthContext,
  req: Request,
  res: Response,
  user: SessionToken | null | undefined,
): Promise<void> => {
  const refusal = user
    ? renewalRefusalOf(user, ctx.web.cookie.maxAge)
    : "session-expired";
  if (!user || refusal) {
    sessionEnds(res, refusal ?? "session-expired");
    return;
  }

  const sessionUser = await reloadSessionUser(ctx, user.sub, user.roles);
  if (!sessionUser) {
    sessionEnds(res, "session-expired");
    return;
  }
  // The refreshed token is for the same host: createJwt sets the issuer
  // and the audience ["variamos-platform", host] again, which vms_projects
  // reads since the Python variamos-security 0.0.3. It keeps the time of
  // the sign-in; a token issued before auth_time gets one, the time of
  // this renewal: nobody is signed out by the change.
  const token = await createSessionJwt(sessionUser, audienceHostOf(user.aud), {
    authTime: user.auth_time,
  });

  const redirect = withLocalDevToken(
    ctx.redirectUrl("getSessionInfo", req, res),
    token,
  );
  const origin = req.headers.origin;
  const localDev = origin !== undefined && isLocalDevOrigin(origin);

  res
    .cookie("authToken", token, ctx.cookieOptions())
    .status(200)
    .json(
      new ResponseModel<SessionInfoResponse>("getSessionInfo").withResponse({
        user: sessionUser,
        authToken: localDev ? token : undefined,
        redirect: redirect?.toString(),
      }),
    );
};

const sessionInfo =
  (ctx: AuthContext): RequestHandler =>
  async (req, res) => {
    const response = new ResponseModel<SessionInfoResponse>("getSessionInfo");

    try {
      // Cut by its account: sessionCutoff took the token out (EV-163)
      if (isSessionEnded(res)) {
        sessionEnds(res, "session-ended");
        return;
      }
      const authToken = getToken(req);
      const validationResponse = await validateToken(authToken);
      const user = validationResponse.data;

      if (validationResponse.errorCode) {
        res.status(validationResponse.errorCode).json(validationResponse);
        return;
      }
      if (!isSessionExpired(user?.exp)) {
        const redirect = withLocalDevToken(
          ctx.redirectUrl("getSessionInfo", req, res),
          authToken,
        );

        res.status(200).json(
          response.withResponse({
            user: sessionInfoToSessionUser(user),
            redirect: redirect?.toString(),
          }),
        );
        return;
      }

      await renewSession(ctx, req, res, user);
    } catch (error) {
      logger.err("Error verifying JWT:");
      logger.err(error);
      res
        .status(HttpStatusCodes.UNAUTHORIZED)
        .json(
          response.withError(
            DomainErrorCodes.UNAUTHORIZED_ACCESS,
            "Session validation error",
          ),
        );
    }
  };

const logout =
  (ctx: AuthContext): RequestHandler =>
  (_, res) => {
    const cookieOptions = ctx.cookieOptions({
      maxAge: false,
    });

    res.clearCookie("authToken", cookieOptions);
    res.status(200).json(new ResponseModel<void>("logout"));
  };

/**
 * "Sign out everywhere" (EV-163): ends every session of the account, this
 * one included, and clears its cookie. Guests have no account to cut.
 */
const signOutEverywhere =
  (ctx: AuthContext): RequestHandler =>
  async (req, res) => {
    const transactionId = "signOutEverywhere";
    const user = signedInUser(req);
    if (
      !user.id ||
      user.roles?.some((role) => role.toLowerCase() === "guest")
    ) {
      res
        .status(HttpStatusCodes.FORBIDDEN)
        .json(
          new ResponseModel<void>(transactionId).withError(
            DomainErrorCodes.FORBIDDEN,
            "Only a signed-in account can sign out everywhere.",
          ),
        );
      return;
    }
    try {
      const response = await ctx.userManagementUseCase.signOutEverywhere(
        new RequestModel(transactionId, user.id, user.id),
      );
      if (!response.errorCode) {
        res.clearCookie("authToken", ctx.cookieOptions({ maxAge: false }));
      }
      res.status(mapDomainErrorToHttpStatus(response.errorCode)).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const setRedirect =
  (ctx: AuthContext): RequestHandler =>
  (request, res) => {
    const response = new ResponseModel<void>("setRedirect");
    const body = readBody(redirectBody, request, res, "setRedirect");
    if (!body) return;
    const { url } = body;

    // The page to go back to is set by a page of ours only: another site
    // could otherwise send a visitor elsewhere after sign-in (FRS-22)
    const origin = request.headers.origin;
    if (!origin || !isAllowedOrigin(origin)) {
      res
        .status(HttpStatusCodes.FORBIDDEN)
        .json(
          response.withError(DomainErrorCodes.FORBIDDEN, "Origin not allowed."),
        );
      return;
    }

    if (!url) {
      res.status(200).json(response);
      return;
    }

    let isAllowed = false;

    try {
      const redirect = new URL(url);
      isAllowed = isAllowedRedirect(redirect);
    } catch (error) {
      logger.err(`POST: ${AUTH_ROUTE}/redirects Invalid redirect URL:`);
      logger.err(describeError(error));
    }

    if (isAllowed) {
      res.cookie("redirectTo", url, ctx.cookieOptions({ sameSite: "none" }));
    }

    res.status(200).json(response);
  };

/**
 * Session routes: read or refresh the session, sign out here or everywhere,
 * the page to go back to.
 */
export function addSessionRoutes(router: Router, ctx: AuthContext): void {
  router.get("/session-info", sessionInfo(ctx));
  router.post("/logout", logout(ctx));
  router.post(
    "/sign-out-everywhere",
    hasPermissions(["my-account::update"]),
    signOutEverywhere(ctx),
  );
  router.post("/redirects", setRedirect(ctx));
}
