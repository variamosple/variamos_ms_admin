import { hasPermissions } from "@variamosple/variamos-security";
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from "express";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { PermissionFilter } from "#src/Domain/Permission/Entity/PermissionFilter.js";
import type { PermissionUseCase } from "#src/Domain/Permission/UseCase/PermissionUseCase.js";
import { actorOf } from "./actor.js";
import { nameBody } from "./adminRequestBodies.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { pageOf, sendInvalidPage } from "./pagination.js";
import { queryText } from "./queryText.js";
import { checkedBody, validBody } from "./requestBody.js";
import { type AccessGuard, withAccess } from "./requireAccess.js";
import { refuseId, refuseInput, toId } from "./routeIds.js";

export const PERMISSIONS_V1_ROUTE = "/v1/permissions";

// Rows of a page when the query string names no size (INF-01)
const PERMISSIONS_PAGE_SIZE = 10;

/** The permission id of the path, or null once the refusal is sent. */
const permissionIdOf = (
  req: Request<{ permissionId: string }>,
  res: Response,
  transactionId: string,
): number | null => {
  const permissionId = toId(req.params.permissionId);
  if (permissionId === null) refuseId(res, transactionId, "permissionId");
  return permissionId;
};

const queryPermissions =
  (permissionUseCase: PermissionUseCase): RequestHandler =>
  async (req, res) => {
    const transactionId = "queryPermissions";
    const { name = null, sortBy, sortOrder } = req.query;
    const page = pageOf(req.query, PERMISSIONS_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, transactionId);
    try {
      const filter: PermissionFilter = PermissionFilter.builder()
        .setName(queryText(name))
        .setPageNumber(page.pageNumber)
        .setPageSize(page.pageSize)
        .setSort(sortBy, sortOrder)
        .build();

      const request = new RequestModel<PermissionFilter>(transactionId, filter);
      const response = await permissionUseCase.queryPermissions(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const createPermission =
  (permissionUseCase: PermissionUseCase): RequestHandler =>
  async (req, res) => {
    const transactionId = "createPermission";
    const { name } = checkedBody(nameBody, req);
    try {
      if (!name) {
        refuseInput(res, transactionId, "name is required.");
        return;
      }

      let permission: Permission;
      try {
        permission = new Permission(null, name);
      } catch (error) {
        refuseInput(res, transactionId, errorMessage(error));
        return;
      }

      const request = new RequestModel<Permission>(
        transactionId,
        permission,
        actorOf(req),
      );
      const response = await permissionUseCase.createPermission(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const deletePermission =
  (permissionUseCase: PermissionUseCase) =>
  async (
    req: Request<{ permissionId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "deletePermission";
    const permissionId = toId(req.params.permissionId);
    if (permissionId === null) {
      return () => refuseId(res, transactionId, "permissionId");
    }
    try {
      const request = new RequestModel<number>(
        transactionId,
        permissionId,
        actorOf(req),
      );
      const response = await permissionUseCase.deletePermission(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const queryPermissionById =
  (
    permissionUseCase: PermissionUseCase,
  ): RequestHandler<{ permissionId: string }> =>
  async (req: Request<{ permissionId: string }>, res) => {
    const transactionId = "queryPermissionById";
    const permissionId = permissionIdOf(req, res, transactionId);
    if (permissionId === null) return;
    try {
      const request = new RequestModel<number>(transactionId, permissionId);
      const response = await permissionUseCase.queryById(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const updatePermission =
  (permissionUseCase: PermissionUseCase) =>
  async (
    req: Request<{ permissionId: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "updatePermission";
    const permissionId = toId(req.params.permissionId);
    if (permissionId === null) {
      return () => refuseId(res, transactionId, "permissionId");
    }
    const { name } = checkedBody(nameBody, req);
    try {
      if (!name) {
        return () => refuseInput(res, transactionId, "name is required.");
      }

      let permission: Permission;
      try {
        permission = new Permission(permissionId, name);
      } catch (error) {
        return () => refuseInput(res, transactionId, errorMessage(error));
      }

      const request = new RequestModel<Permission>(
        transactionId,
        permission,
        actorOf(req),
      );
      const response = await permissionUseCase.updatePermission(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      return () => {
        res.status(status).json(response);
      };
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

export function createPermissionsRouter(
  permissionUseCase: PermissionUseCase,
  accessGuard: AccessGuard,
): Router {
  const permissionsV1Router = Router();

  permissionsV1Router.get(
    "/",
    hasPermissions(["permissions::query"]),
    queryPermissions(permissionUseCase),
  );

  permissionsV1Router.post(
    "/",
    hasPermissions(["permissions::create"]),
    validBody(nameBody, "createPermission"),
    createPermission(permissionUseCase),
  );

  permissionsV1Router.delete(
    "/:permissionId",
    hasPermissions(["permissions::delete"]),
    withAccess<{ permissionId: string }>(
      accessGuard,
      (req) => {
        const permissionId = toId(req.params.permissionId);
        return permissionId
          ? { kind: "delete-permission", permissionId }
          : null;
      },
      deletePermission(permissionUseCase),
    ),
  );

  permissionsV1Router.get(
    "/:permissionId",
    hasPermissions(["permissions::query"]),
    queryPermissionById(permissionUseCase),
  );

  permissionsV1Router.put(
    "/:permissionId",
    hasPermissions(["permissions::update"]),
    validBody(nameBody, "updatePermission"),
    withAccess<{ permissionId: string }>(
      accessGuard,
      (req) => {
        const permissionId = toId(req.params.permissionId);
        return permissionId
          ? { kind: "update-permission", permissionId }
          : null;
      },
      updatePermission(permissionUseCase),
    ),
  );

  return permissionsV1Router;
}
