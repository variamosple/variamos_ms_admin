import { hasPermissions } from "@variamosple/variamos-security";
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from "express";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { UserFilter } from "#src/Domain/User/Entity/UserFilter.js";
import type { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import type { UserPasswordUseCase } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import type { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { actorOf, signedInUser } from "./actor.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { pageOf, sendInvalidPage } from "./pagination.js";
import { queryText } from "./queryText.js";
import { accountLimiter } from "./RateLimits.js";
import { type AccessGuard, withAccess } from "./requireAccess.js";
import { refuseId, toUserId } from "./routeIds.js";
import { USER_ROLES_V1_ROUTE } from "./UserRolesV1Router.js";

/** What the account routes use. */
export interface UsersRouterDependencies {
  userQueryUseCase: UserQueryUseCase;
  userPasswordUseCase: UserPasswordUseCase;
  userManagementUseCase: UserManagementUseCase;
  userRolesRouter: Router;
  accessGuard: AccessGuard;
}

export const USERS_V1_ROUTE = "/v1/users";

// Rows of a page when the query string names no size (INF-01)
const USERS_PAGE_SIZE = 10;

const queryUsers =
  (userQueryUseCase: UserQueryUseCase): RequestHandler =>
  async (req, res) => {
    const transactionId = "queryUsers";
    const { name = null, search = null, sortBy, sortOrder } = req.query;
    const page = pageOf(req.query, USERS_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, transactionId);
    try {
      const filter: UserFilter = UserFilter.builder()
        .setSearch(queryText(search))
        .setName(queryText(name))
        .setPageNumber(page.pageNumber)
        .setPageSize(page.pageSize)
        .setSort(sortBy, sortOrder)
        .build();

      const request = new RequestModel<UserFilter>(transactionId, filter);
      const response = await userQueryUseCase.queryList(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryUserById =
  (userQueryUseCase: UserQueryUseCase): RequestHandler<{ userId: string }> =>
  async (req: Request<{ userId: string }>, res) => {
    const transactionId = "queryUserById";
    const userId = toUserId(req.params.userId);
    if (userId === null) return refuseId(res, transactionId, "userId");

    try {
      const request = new RequestModel<string>(transactionId, userId);
      const response = await userQueryUseCase.queryById(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const generateRecoveryLink =
  (userPasswordUseCase: UserPasswordUseCase) =>
  async (
    req: Request<{ userId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "generateRecoveryLink";
    const userId = toUserId(req.params.userId);
    if (userId === null) {
      return () => refuseId(res, transactionId, "userId");
    }
    const adminId = signedInUser(req).id;

    try {
      const request = new RequestModel<{ userId: string; adminId: string }>(
        transactionId,
        {
          userId,
          adminId,
        },
      );
      const response = await userPasswordUseCase.generateLink(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const disableUser =
  (userManagementUseCase: UserManagementUseCase) =>
  async (
    req: Request<{ userId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "disableUser";
    const userId = toUserId(req.params.userId);
    if (userId === null) {
      return () => refuseId(res, transactionId, "userId");
    }

    try {
      const request = new RequestModel<string>(
        transactionId,
        userId,
        actorOf(req),
      );
      const response = await userManagementUseCase.disable(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const enableUser =
  (userManagementUseCase: UserManagementUseCase) =>
  async (
    req: Request<{ userId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "enableUser";
    const userId = toUserId(req.params.userId);
    if (userId === null) {
      return () => refuseId(res, transactionId, "userId");
    }

    try {
      const request = new RequestModel<string>(
        transactionId,
        userId,
        actorOf(req),
      );
      const response = await userManagementUseCase.enable(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const deleteUser =
  (userManagementUseCase: UserManagementUseCase) =>
  async (
    req: Request<{ userId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "deleteUser";
    const userId = toUserId(req.params.userId);
    if (userId === null) {
      return () => refuseId(res, transactionId, "userId");
    }

    try {
      const request = new RequestModel<string>(
        transactionId,
        userId,
        actorOf(req),
      );
      const response = await userManagementUseCase.delete(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

export function createUsersRouter(
  dependencies: UsersRouterDependencies,
): Router {
  const {
    userQueryUseCase,
    userPasswordUseCase,
    userManagementUseCase,
    userRolesRouter,
    accessGuard,
  } = dependencies;
  const router = Router();

  router.get(
    "/",
    hasPermissions(["users::query"]),
    queryUsers(userQueryUseCase),
  );

  router.get(
    "/:userId",
    hasPermissions(["users::query"]),
    queryUserById(userQueryUseCase),
  );

  router.post(
    "/:userId/recovery-link",
    hasPermissions(["users::update"]),
    accountLimiter("generateRecoveryLink", "recoveryLinkPerAccount"),
    withAccess<{ userId: string }>(
      accessGuard,
      (req) => {
        const userId = toUserId(req.params.userId);
        return userId ? { kind: "recovery-link", userId } : null;
      },
      generateRecoveryLink(userPasswordUseCase),
    ),
  );

  router.put(
    "/:userId/disable",
    hasPermissions(["users::update"]),
    withAccess<{ userId: string }>(
      accessGuard,
      (req) => {
        const userId = toUserId(req.params.userId);
        return userId ? { kind: "disable-account", userId } : null;
      },
      disableUser(userManagementUseCase),
    ),
  );

  router.put(
    "/:userId/enable",
    hasPermissions(["users::update"]),
    withAccess<{ userId: string }>(
      accessGuard,
      (req) => {
        const userId = toUserId(req.params.userId);
        return userId ? { kind: "enable-account", userId } : null;
      },
      enableUser(userManagementUseCase),
    ),
  );

  router.delete(
    "/:userId",
    hasPermissions(["users::delete"]),
    withAccess<{ userId: string }>(
      accessGuard,
      (req) => {
        const userId = toUserId(req.params.userId);
        return userId ? { kind: "delete-account", userId } : null;
      },
      deleteUser(userManagementUseCase),
    ),
  );

  router.use(USER_ROLES_V1_ROUTE, userRolesRouter);

  return router;
}
