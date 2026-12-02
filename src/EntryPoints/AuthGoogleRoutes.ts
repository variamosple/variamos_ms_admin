import type { Request, RequestHandler, Response, Router } from "express";
import { OAuth2Client } from "google-auth-library";
import { describeError } from "#src/common/describeError.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  GOOGLE_SIGN_IN_REFUSALS,
  type GoogleProfile,
  isVerifiedClaim,
} from "#src/Domain/User/Entity/GoogleIdentity.js";
import type { User } from "#src/Domain/User/Entity/User.js";
import { recordAccess } from "./accessJournal.js";
import {
  type AuthContext,
  recordSignInStep,
  sessionUserOf,
} from "./authContext.js";
import { googleCallbackBody } from "./authRequestBodies.js";
import {
  type AuthWebSettings,
  MFA_PENDING_COOKIE,
  trustedDeviceToken,
} from "./authWeb.js";
import { readBody } from "./requestBody.js";
import { createSessionJwt } from "./sessionToken.js";

/**
 * Whether the g_csrf_token cookie Google sets on our domain matches the one
 * it posts with the credential (redirect mode of Sign In With Google).
 */
const hasMatchingGoogleCsrfToken = (
  req: Request,
  bodyToken: string | undefined,
): boolean => {
  const cookieToken: unknown = req.cookies?.g_csrf_token;
  return (
    typeof cookieToken === "string" &&
    cookieToken !== "" &&
    cookieToken === bodyToken
  );
};

/**
 * One client per application: it keeps the public keys of Google between
 * sign-ins instead of fetching them on each callback (AUTH-18).
 */
const googleClients = new Map<string, OAuth2Client>();
const googleClientFor = (clientId: string): OAuth2Client => {
  let client = googleClients.get(clientId);
  if (!client) {
    client = new OAuth2Client(clientId);
    googleClients.set(clientId, client);
  }
  return client;
};

const validateGoogleCode = async (
  token: string,
  clientId: string,
): Promise<GoogleProfile> => {
  try {
    const client = googleClientFor(clientId);

    // The token must have been issued for this application
    const ticket = await client.verifyIdToken({
      idToken: token,
      audience: clientId,
    });

    const payload = ticket.getPayload();

    if (!payload) {
      throw new Error("Invalid JWT token format.");
    }

    return {
      sub: payload.sub,
      email: payload.email || "",
      name: payload.name || "",
      emailVerified: isVerifiedClaim(payload.email_verified),
      hostedDomain: payload.hd || undefined,
    };
  } catch (err) {
    logger.err(describeError(err));
    throw new Error("Error when validating Google's user data.", {
      cause: err,
    });
  }
};

/**
 * A refused Google sign-in, recorded with its reason; the login page
 * shows the message of a reason code, never a text read from its address
 * (T-16).
 */
const refuseGoogleSignIn = async (
  ctx: AuthContext,
  req: Request,
  res: Response,
  refused: { response: ResponseModel<User>; email: string | undefined },
) => {
  const { response, email } = refused;
  const { accessJournal } = ctx;
  const inactive = response.errorCode === DomainErrorCodes.FORBIDDEN;
  const refusal = GOOGLE_SIGN_IN_REFUSALS.find(
    (code) => code === response.message,
  );
  const account = email ? await accessJournal.accountByEmail(email) : null;
  recordAccess(accessJournal, req, res, {
    event: "sign-in.google",
    outcome: "failed",
    reason: inactive ? "account_inactive" : (refusal ?? "sign_in_failed"),
    userId: account?.id,
  });
  const reason = inactive ? "account-inactive" : "sign-in-failed";
  res.redirect(302, `${ctx.web.loginRedirectUri}?reason=${reason}`);
};

// An error after the checks: recorded once, back to the login page
const failGoogleSignIn = (ctx: AuthContext, req: Request, res: Response) => {
  const { accessJournal } = ctx;
  if (!res.locals.accessRecorded) {
    recordAccess(accessJournal, req, res, {
      event: "sign-in.google",
      outcome: "failed",
      reason: "sign_in_failed",
    });
  }
  res.redirect(302, `${ctx.web.loginRedirectUri}?reason=sign-in-failed`);
};

// The login page asks the code of the second factor
const askGoogleMfaCode = async (
  ctx: AuthContext,
  res: Response,
  pendingToken: string,
) => {
  const { mfaSignIn } = ctx;
  res.cookie(MFA_PENDING_COOKIE, pendingToken, ctx.mfaPendingCookieOptions());
  const days = await mfaSignIn.trustedDeviceDays();
  res.redirect(
    302,
    `${ctx.web.loginRedirectUri}?mfa=required&trustedDeviceDays=${days}`,
  );
};

/**
 * Where a Google sign-in goes: home, or first the login page for an account
 * without a country. That page offers the country of the browser, as after a
 * password, then goes to its home page (EV-90). Once the country is saved,
 * straight home. The address carries no page to go to: a link could then
 * send a visitor anywhere.
 */
const afterGoogleSignIn = (web: AuthWebSettings, account: User): string => {
  if (account.countryCode || !web.loginRedirectUri) {
    return `${web.homeRedirectUri}`;
  }
  return `${web.loginRedirectUri}?signed-in=google`;
};

const googleCallback =
  (ctx: AuthContext): RequestHandler =>
  async (req, res) => {
    const { userAuthUseCase, mfaSignIn, accessJournal } = ctx;
    const transactionId = "loginWithGoogle";
    // Without its client identifier, no credential can be checked against
    // this application: the sign-in is refused (AUTH-17)
    const clientId = ctx.web.googleClientId;
    if (!clientId) {
      recordAccess(accessJournal, req, res, {
        event: "sign-in.google",
        outcome: "failed",
        reason: "google_not_configured",
      });
      res.redirect(302, `${ctx.web.loginRedirectUri}?reason=sign-in-failed`);
      return;
    }
    const body = readBody(googleCallbackBody, req, res, transactionId);
    if (!body) return;
    const { credential } = body;
    // Google posts the same random value in a cookie of our domain and in
    // the body; only a page of ours can set the cookie, so another site
    // cannot post a credential in the name of a visitor (EV-70 lot 5).
    // Refused since production showed that the cookie arrives.
    if (!hasMatchingGoogleCsrfToken(req, body.g_csrf_token)) {
      recordAccess(accessJournal, req, res, {
        event: "sign-in.google",
        outcome: "failed",
        reason: "google_csrf_mismatch",
      });
      res.redirect(302, `${ctx.web.loginRedirectUri}?reason=sign-in-failed`);
      return;
    }
    try {
      const profile = await validateGoogleCode(credential, clientId);

      const request = new RequestModel<GoogleProfile>(transactionId, profile);
      const response = await userAuthUseCase.signInWithGoogle(request);

      // The login page shows the message of a reason code, never a text
      // read from its address (T-16)
      if (response.errorCode) {
        await refuseGoogleSignIn(ctx, req, res, {
          response,
          email: profile.email,
        });
        return;
      }

      if (!response.data) {
        recordAccess(accessJournal, req, res, {
          event: "sign-in.google",
          outcome: "failed",
          reason: "sign_in_failed",
        });
        res.redirect(302, `${ctx.web.loginRedirectUri}?reason=sign-in-failed`);
        return;
      }

      const sessionUser = sessionUserOf(response.data);

      const pendingToken = await mfaSignIn.begin(
        sessionUser.id,
        trustedDeviceToken(req),
      );
      recordSignInStep(ctx, req, res, {
        event: "sign-in.google",
        userId: sessionUser.id,
        pendingToken,
      });
      if (pendingToken) {
        await askGoogleMfaCode(ctx, res, pendingToken);
        return;
      }

      const redirect = ctx.redirectUrl(transactionId, req, res, false);
      const token = await createSessionJwt(
        sessionUser,
        redirect?.hostname || ctx.web.cookie.domain,
      );

      res.cookie("authToken", token, ctx.cookieOptions());

      res.redirect(302, afterGoogleSignIn(ctx.web, response.data));
    } catch (err) {
      logger.err(describeError(err));
      failGoogleSignIn(ctx, req, res);
    }
  };

/** Sign-in with Google. */
export function addGoogleRoutes(router: Router, ctx: AuthContext): void {
  router.post("/google/callback", googleCallback(ctx));
}
