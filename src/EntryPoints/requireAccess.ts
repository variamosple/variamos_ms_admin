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
  /**
   * Runs `work` inside one serialized database transaction so the access check
   * and the subsequent RBAC mutation observe a single consistent state.
   */
  runSerialized?<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * Applies the role hierarchy after hasPermissions for read-only routes.
 * `toCheck` reads the ids with toId and toUserId (routeIds.ts), as the route
 * handler does; it returns null when an id does not read, and the guard then
 * answers 400: a request the guard could not check never reaches the handler.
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

export interface AccessResult {
  status: number;
  body: unknown;
}

/**
 * Serializes the role hierarchy check together with the mutating handler in
 * one locked transaction, and sends the HTTP response only after the
 * transaction has committed and released its lock.
 */
export function withAccess<
  C extends AccessCheck = AccessCheck,
  P extends Record<string, string> = Record<string, string>,
>(
  guard: AccessGuard,
  transactionId: string,
  toCheck: (req: Request<P>) => C | null,
  run: (req: Request<P>, check: C) => Promise<AccessResult> | AccessResult,
): RequestHandler<P> {
  return async (req: Request<P>, res: Response) => {
    const check = toCheck(req);
    if (!check) {
      refuseInput(res, "authorizeAccess", "An id of the request is not valid.");
      return;
    }
    const execute = async (): Promise<AccessResult> => {
      const decision = await guard.authorize(actorOf(req), check);
      if (decision.errorCode) {
        return {
          status: mapDomainErrorToHttpStatus(decision.errorCode),
          body: decision,
        };
      }
      return await run(req, check);
    };
    try {
      const result = guard.runSerialized
        ? await guard.runSerialized(execute)
        : await execute();
      res.status(result.status).json(result.body);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };
}
