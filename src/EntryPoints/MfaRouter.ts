import {
  hasPermissions,
  isNamedAccount,
  type SessionUser,
} from "@variamosple/variamos-security";
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import logger from "#src/common/logger.js";
import { maskEmail } from "#src/common/maskEmail.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { MfaProof } from "#src/Domain/Mfa/Service/MfaProofService.js";
import type { TrustedDeviceUseCase } from "#src/Domain/Mfa/UseCase/TrustedDeviceUseCase.js";
import type { UserMfaUseCase } from "#src/Domain/Mfa/UseCase/UserMfaUseCase.js";
import {
  mfaCodeBody,
  mfaDisableBody,
  mfaEmailCodeBody,
  mfaProofBody,
} from "./adminRequestBodies.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import type { SessionKeeper } from "./keepSession.js";
import { accountLimiter, mfaFailureLimiter } from "./RateLimits.js";
import { checkedBody, validBody } from "./requestBody.js";

export const MFA_ROUTE = "/auth/mfa";

/** Longest value accepted for a password or a code. */
export type PermissionGuard = (permissions: string[]) => RequestHandler;

/** The proof of the body: the mailed code when sent, else the password. */
const proofOf = (body: { password?: string; emailCode?: string }): MfaProof =>
  body.emailCode === undefined
    ? { password: body.password ?? "" }
    : { emailCode: body.emailCode };

const isGuest = (user: SessionUser) =>
  user.roles?.some((role) => role.toLowerCase() === "guest") ?? false;

/**
 * The handler of a 2FA route: for a signed-in account only, never cached,
 * the result of the work sent with its HTTP status.
 */
const handle =
  (
    transactionId: string,
    work: (
      user: SessionUser,
      req: Request,
      res: Response,
    ) => Promise<ResponseModel<unknown>>,
  ) =>
  async (req: Request, res: Response) => {
    // Secrets and recovery codes must not stay in any cache
    res.setHeader("Cache-Control", "no-store");
    const user = req.user;
    if (!user?.id || isGuest(user)) {
      res
        .status(HttpStatusCodes.FORBIDDEN)
        .json(
          new ResponseModel(transactionId).withError(
            DomainErrorCodes.FORBIDDEN,
            "Two-factor authentication needs a signed-in account.",
          ),
        );
      return;
    }
    try {
      const response = await work(user, req, res);
      res.status(mapDomainErrorToHttpStatus(response.errorCode)).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const mfaGuards = (
  requirePermissions: PermissionGuard,
  permissions: string[],
): RequestHandler[] =>
  requirePermissions === hasPermissions
    ? [isNamedAccount, hasPermissions(permissions)]
    : [requirePermissions(permissions)];

/**
 * Two-factor authentication of one's own account (SPC-2026-10-17-001):
 * status, enrollment with a first code, and removal. Guests have no
 * account, so no second factor.
 */
export function createMfaRouter(
  useCase: UserMfaUseCase,
  trustedDevices: Pick<TrustedDeviceUseCase, "forgetAll">,
  keepSession: SessionKeeper,
  requirePermissions: PermissionGuard = hasPermissions,
): Router {
  const router = Router();
  const failureLimiter = mfaFailureLimiter();

  router.get(
    "/",
    ...mfaGuards(requirePermissions, ["my-account::query"]),
    handle("getMfaStatus", (user) => useCase.status("getMfaStatus", user.id)),
  );

  // The proof of an account without a password, mailed to it (AUTH-06)
  router.post(
    "/email-code",
    ...mfaGuards(requirePermissions, ["my-account::update"]),
    accountLimiter("sendMfaEmailCode", "mfaEmailCodePerAccount"),
    validBody(mfaEmailCodeBody, "sendMfaEmailCode"),
    handle("sendMfaEmailCode", async (user, req) => {
      const response = await useCase.sendEmailCode(
        "sendMfaEmailCode",
        user.id,
        checkedBody(mfaEmailCodeBody, req).purpose,
      );
      // The page shows where the code went, never the whole address
      if (response.data) {
        response.data = {
          ...response.data,
          sentTo: maskEmail(response.data.sentTo),
        };
      }
      return response;
    }),
  );

  router.post(
    "/enrollment",
    ...mfaGuards(requirePermissions, ["my-account::update"]),
    // After the limiter: a refused body counts as a failure, as before
    failureLimiter,
    validBody(mfaProofBody, "startMfaEnrollment"),
    handle("startMfaEnrollment", (user, req) =>
      useCase.startEnrollment(
        "startMfaEnrollment",
        user.id,
        user.email,
        proofOf(checkedBody(mfaProofBody, req)),
      ),
    ),
  );

  router.post(
    "/enrollment/confirm",
    ...mfaGuards(requirePermissions, ["my-account::update"]),
    failureLimiter,
    validBody(mfaCodeBody, "confirmMfaEnrollment"),
    handle("confirmMfaEnrollment", (user, req) =>
      useCase.confirmEnrollment(
        "confirmMfaEnrollment",
        user.id,
        checkedBody(mfaCodeBody, req).code,
      ),
    ),
  );

  router.post(
    "/disable",
    ...mfaGuards(requirePermissions, ["my-account::update"]),
    failureLimiter,
    validBody(mfaDisableBody, "disableMfa"),
    handle("disableMfa", async (user, req, res) => {
      const body = checkedBody(mfaDisableBody, req);
      const response = await useCase.disable(
        "disableMfa",
        user.id,
        proofOf(body),
        body.code,
      );
      // The other sessions are cut; this browser keeps its own (EV-163)
      if (!response.errorCode) {
        await keepSession(req, res);
      }
      return response;
    }),
  );

  // Asks the code again on every browser the user trusted (lot 6)
  router.delete(
    "/trusted-devices",
    ...mfaGuards(requirePermissions, ["my-account::update"]),
    handle("forgetTrustedDevices", async (user) => {
      const removed = await trustedDevices.forgetAll(user.id);
      logger.info(`[MFA] User ${user.id} forgot ${removed} trusted browser(s)`);
      return new ResponseModel<{ removed: number }>(
        "forgetTrustedDevices",
      ).withResponse({ removed });
    }),
  );

  return router;
}
