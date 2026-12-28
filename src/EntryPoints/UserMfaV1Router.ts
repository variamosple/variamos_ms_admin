import { hasPermissions } from "@variamosple/variamos-security";
import { type Request, type Response, Router } from "express";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { MfaResetUseCase } from "#src/Domain/Mfa/UseCase/MfaResetUseCase.js";
import { signedInUser } from "./actor.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import type { PermissionGuard } from "./MfaRouter.js";
import {
  type AccessGuard,
  requireAccess,
  withAccess,
} from "./requireAccess.js";
import { refuseId, toUserId } from "./routeIds.js";

export const USER_MFA_V1_ROUTE = "/v1/users/:userId/mfa";

/** Created in production by the project lead before the merge. */
export const RESET_MFA_PERMISSION = "users::reset-mfa";

/**
 * Second factor of another account, for administrators
 * (SPC-2026-10-17-001, lot 4): whether it is on, and turning it off when
 * its owner lost it. Turning it off follows the role hierarchy, never on
 * one's own account.
 */
export function createUserMfaRouter(
  useCase: MfaResetUseCase,
  accessGuard: AccessGuard,
  requirePermissions: PermissionGuard = hasPermissions,
): Router {
  const router = Router({ mergeParams: true });

  const send = <T>(res: Response, response: ResponseModel<T>) => {
    res.status(mapDomainErrorToHttpStatus(response.errorCode)).json(response);
  };

  const fail = (res: Response, transactionId: string, error: unknown) => {
    sendError(res, error, transactionId);
  };

  // AUTH-12: reading the second factor of an account follows the same
  // hierarchy as resetting it (a lower role could see which superiors have none)
  const resetCheck = (req: Request<{ userId: string }>) => {
    const userId = toUserId(req.params.userId);
    return userId ? { kind: "reset-mfa" as const, userId } : null;
  };
  const guardAccount = requireAccess(accessGuard, (req) => {
    const userId = toUserId(req.params.userId);
    return userId ? { kind: "reset-mfa", userId } : null;
  });

  router.get(
    "/",
    requirePermissions([RESET_MFA_PERMISSION]),
    guardAccount,
    async (req: Request<{ userId: string }>, res) => {
      const transactionId = "getAccountMfaStatus";
      const userId = toUserId(req.params.userId);
      if (userId === null) return refuseId(res, transactionId, "userId");
      try {
        send(res, await useCase.status(transactionId, userId));
      } catch (error) {
        fail(res, transactionId, error);
      }
    },
  );

  router.delete(
    "/",
    requirePermissions([RESET_MFA_PERMISSION]),
    withAccess<{ userId: string }>(
      accessGuard,
      resetCheck,
      async (req, res) => {
        const transactionId = "resetAccountMfa";
        const userId = toUserId(req.params.userId);
        if (userId === null)
          return () => refuseId(res, transactionId, "userId");
        const adminId = signedInUser(req).id;
        try {
          const result = await useCase.reset(transactionId, userId, adminId);
          return () => send(res, result);
        } catch (error) {
          return () => fail(res, transactionId, error);
        }
      },
    ),
  );

  return router;
}
