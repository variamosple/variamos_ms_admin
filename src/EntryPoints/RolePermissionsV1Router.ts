import { hasPermissions } from "@variamosple/variamos-security";
import { type Request, type RequestHandler, Router } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { RolePermission } from "#src/Domain/Role/Entity/RolePermission.js";
import { RolePermissionFilter } from "#src/Domain/Role/Entity/RolePermissionFilter.js";
import type { RolePermissionUseCase } from "#src/Domain/Role/UseCase/RolePermissionUseCase.js";
import { actorOf } from "./actor.js";
import { rolePermissionBody } from "./adminRequestBodies.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { pageOf, sendInvalidPage } from "./pagination.js";
import { checkedBody, validBody } from "./requestBody.js";
import {
  type AccessGuard,
  type AccessResult,
  withAccess,
} from "./requireAccess.js";
import { refuseId, toId } from "./routeIds.js";

export const ROLE_PERMISSIONS_V1_ROUTE = "/:roleId/permissions";

// Rows of a page when the query string names no size (INF-01)
const ROLE_PERMISSIONS_PAGE_SIZE = 10;

const queryRolePermissions =
  (
    rolePermissionUseCase: RolePermissionUseCase,
  ): RequestHandler<{ roleId: string }> =>
  async (req: Request<{ roleId: string }>, res) => {
    const transactionId = "queryRolePermissions";
    const { search } = req.query;
    const page = pageOf(req.query, ROLE_PERMISSIONS_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, transactionId);
    const roleId = toId(req.params.roleId);
    if (roleId === null) return refuseId(res, transactionId, "roleId");
    try {
      const filter: RolePermissionFilter = RolePermissionFilter.builder()
        .setRoleId(roleId)
        .setPageNumber(page.pageNumber)
        .setPageSize(page.pageSize)
        .setSearch(typeof search === "string" && search ? search : null)
        .build();

      const request = new RequestModel<RolePermissionFilter>(
        transactionId,
        filter,
      );
      const response =
        await rolePermissionUseCase.queryRolePermissions(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const createRolePermission =
  (rolePermissionUseCase: RolePermissionUseCase) =>
  async (
    req: Request<{ roleId: string }>,
    check: { kind: "add-permission"; roleId: number; permissionId: number },
  ): Promise<AccessResult> => {
    const transactionId = "createRolePermission";
    const rolePermission: RolePermission = new RolePermission(
      check.roleId,
      check.permissionId,
    );

    const request = new RequestModel<RolePermission>(
      transactionId,
      rolePermission,
      actorOf(req),
    );
    const response = await rolePermissionUseCase.createRolePermission(request);

    const status = response.errorCode
      ? mapDomainErrorToHttpStatus(response.errorCode)
      : HttpStatusCodes.CREATED;
    return { status, body: response };
  };

const deleteRolePermission =
  (rolePermissionUseCase: RolePermissionUseCase) =>
  async (
    req: Request<{ roleId: string; permissionId: string }>,
    check: { kind: "remove-permission"; roleId: number; permissionId: number },
  ): Promise<AccessResult> => {
    const transactionId = "deleteRolePermission";
    const rolePermission: RolePermission = new RolePermission(
      check.roleId,
      check.permissionId,
    );

    const request = new RequestModel<RolePermission>(
      transactionId,
      rolePermission,
      actorOf(req),
    );
    const response = await rolePermissionUseCase.deleteRolePermission(request);

    return {
      status: mapDomainErrorToHttpStatus(response.errorCode),
      body: response,
    };
  };

export function createRolePermissionsRouter(
  rolePermissionUseCase: RolePermissionUseCase,
  accessGuard: AccessGuard,
): Router {
  const rolePermissionsV1Router = Router({ mergeParams: true });

  rolePermissionsV1Router.get(
    "/",
    hasPermissions(["roles::query"]),
    queryRolePermissions(rolePermissionUseCase),
  );

  rolePermissionsV1Router.post(
    "/",
    hasPermissions(["roles::update"]),
    validBody(rolePermissionBody, "createRolePermission"),
    withAccess(
      accessGuard,
      "createRolePermission",
      (req: Request<{ roleId: string }>) => {
        const roleId = toId(req.params.roleId);
        const permissionId = toId(
          checkedBody(rolePermissionBody, req).permissionId,
        );
        return roleId && permissionId
          ? { kind: "add-permission" as const, roleId, permissionId }
          : null;
      },
      createRolePermission(rolePermissionUseCase),
    ),
  );

  rolePermissionsV1Router.delete(
    "/:permissionId",
    hasPermissions(["roles::update"]),
    withAccess(
      accessGuard,
      "deleteRolePermission",
      (req: Request<{ roleId: string; permissionId: string }>) => {
        const roleId = toId(req.params.roleId);
        const permissionId = toId(req.params.permissionId);
        return roleId && permissionId
          ? { kind: "remove-permission" as const, roleId, permissionId }
          : null;
      },
      deleteRolePermission(rolePermissionUseCase),
    ),
  );

  return rolePermissionsV1Router;
}
