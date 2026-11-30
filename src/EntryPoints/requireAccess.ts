import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AccessCheck } from "#src/Domain/AccessControl/AccessCheck.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { actorOf } from "./actor.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { refuseInput } from "./routeIds.js";

export interface AccessGuard {
  authorize(
    operatorId: string | undefined,
    check: AccessCheck,
  ): Promise<ResponseModel<void>>;
}

/**
 * Applies the role hierarchy after hasPermissions. `toCheck` reads the ids
 * with toId and toUserId (routeIds.ts), as the route handler does; it
 * returns null when an id does not read, and the guard then answers 400:
 * a request the guard could not check never reaches the handler.
 */
export function requireAccess(
  guard: AccessGuard,
  toCheck: (req: Request) => AccessCheck | null,
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const check = toCheck(req);
    if (!check)
      return refuseInput(
        res,
        "authorizeAccess",
        "An id of the request is not valid.",
      );
    try {
      const decision = await guard.authorize(actorOf(req), check);
      if (decision.errorCode) {
        return res
          .status(mapDomainErrorToHttpStatus(decision.errorCode))
          .json(decision);
      }
      next();
    } catch (error) {
      sendError(res, error, "authorizeAccess");
    }
  };
}
