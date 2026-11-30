import express from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { RolePermission } from "#src/Domain/Role/Entity/RolePermission.js";
import { RolePermissionUseCase } from "#src/Domain/Role/UseCase/RolePermissionUseCase.js";
import { createRolePermissionsRouter } from "./RolePermissionsV1Router.js";
import type { AccessGuard } from "./requireAccess.js";

// Mock dependencies
vi.mock("#src/Domain/Role/UseCase/RolePermissionUseCase");
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) => {
      next();
    },
}));

import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IRolePermissionRepository } from "#src/Domain/Role/Repository/IRolePermissionRepository.js";

const allowAll = {
  authorize: vi.fn(async () => new ResponseModel<void>("authorizeAccess")),
} satisfies AccessGuard;

describe("RolePermissionsV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    const mockRolePermissionUseCase = new RolePermissionUseCase(
      mock<IRolePermissionRepository>(),
      mock<IActivityJournal>(),
    );
    app.use(
      "/v1/roles/:roleId/permissions",
      createRolePermissionsRouter(mockRolePermissionUseCase, allowAll),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /v1/roles/:roleId/permissions", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "queryRolePermissions",
      ).withResponse([]);
      (
        RolePermissionUseCase.prototype.queryRolePermissions as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .get("/v1/roles/1/permissions")
        .query({ pageNumber: 1, pageSize: 10 });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        RolePermissionUseCase.prototype.queryRolePermissions,
      ).toHaveBeenCalledTimes(1);
      expect(
        RolePermissionUseCase.prototype.queryRolePermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryRolePermissions" }),
      );
    });

    it("passes the search to the use case (EV-31)", async () => {
      (
        RolePermissionUseCase.prototype.queryRolePermissions as Mock
      ).mockResolvedValue(
        new ResponseModel("queryRolePermissions").withResponse([]),
      );

      await supertest(app)
        .get("/v1/roles/1/permissions")
        .query({ search: "users" });
      expect(
        RolePermissionUseCase.prototype.queryRolePermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ roleId: 1, search: "users" }),
        }),
      );

      await supertest(app).get("/v1/roles/1/permissions");
      expect(
        RolePermissionUseCase.prototype.queryRolePermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ search: null }),
        }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app).get(
        "/v1/roles/invalid-id/permissions",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel(
        "queryRolePermissions",
      ).withError(DomainErrorCodes.INVALID_INPUT, "Query failed");
      (
        RolePermissionUseCase.prototype.queryRolePermissions as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get("/v1/roles/1/permissions");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query throws an exception", async () => {
      (
        RolePermissionUseCase.prototype.queryRolePermissions as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).get("/v1/roles/1/permissions");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryRolePermissions" }),
      );
    });
  });

  describe("POST /v1/roles/:roleId/permissions", () => {
    it("refuses a permission id sent as a list, before the use case", async () => {
      const response = await supertest(app)
        .post("/v1/roles/1/permissions")
        .send({ permissionId: [2] });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe(
        'The field "permissionId" is invalid.',
      );
      expect(
        RolePermissionUseCase.prototype.createRolePermission,
      ).not.toHaveBeenCalled();
    });

    it("should return 201 on success", async () => {
      const mockRolePerm = new RolePermission(1, 2);
      const expectedResponse = new ResponseModel(
        "createRolePermission",
      ).withResponse(mockRolePerm);
      (
        RolePermissionUseCase.prototype.createRolePermission as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .post("/v1/roles/1/permissions")
        .send({ permissionId: 2 });

      expect(response.status).toBe(HttpStatusCodes.CREATED);
      expect(
        RolePermissionUseCase.prototype.createRolePermission,
      ).toHaveBeenCalledTimes(1);
      expect(
        RolePermissionUseCase.prototype.createRolePermission,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "createRolePermission" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app)
        .post("/v1/roles/invalid-id/permissions")
        .send({ permissionId: 2 });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 when permissionId is missing or invalid", async () => {
      const response = await supertest(app)
        .post("/v1/roles/1/permissions")
        .send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when create fails", async () => {
      const expectedResponse = new ResponseModel(
        "createRolePermission",
      ).withError(DomainErrorCodes.DUPLICATE_ENTITY, "Already exists");
      (
        RolePermissionUseCase.prototype.createRolePermission as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .post("/v1/roles/1/permissions")
        .send({ permissionId: 2 });

      expect(response.status).toBe(HttpStatusCodes.CONFLICT);
    });

    it("should return 500 when create throws an exception", async () => {
      (
        RolePermissionUseCase.prototype.createRolePermission as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app)
        .post("/v1/roles/1/permissions")
        .send({ permissionId: 2 });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "createRolePermission" }),
      );
    });
  });

  describe("DELETE /v1/roles/:roleId/permissions/:permissionId", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "deleteRolePermission",
      ).withResponse(null);
      (
        RolePermissionUseCase.prototype.deleteRolePermission as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).delete("/v1/roles/1/permissions/2");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        RolePermissionUseCase.prototype.deleteRolePermission,
      ).toHaveBeenCalledTimes(1);
      expect(
        RolePermissionUseCase.prototype.deleteRolePermission,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "deleteRolePermission" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app).delete(
        "/v1/roles/invalid-id/permissions/2",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 when permissionId is invalid", async () => {
      const response = await supertest(app).delete(
        "/v1/roles/1/permissions/invalid-id",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when delete fails", async () => {
      const expectedResponse = new ResponseModel(
        "deleteRolePermission",
      ).withError(DomainErrorCodes.ENTITY_NOT_FOUND, "Not found");
      (
        RolePermissionUseCase.prototype.deleteRolePermission as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).delete("/v1/roles/1/permissions/2");

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when delete throws an exception", async () => {
      (
        RolePermissionUseCase.prototype.deleteRolePermission as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).delete("/v1/roles/1/permissions/2");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "deleteRolePermission" }),
      );
    });
  });

  // EV-144 lot 1 (AUTH-01, FEB-20): the guard skipped "3.5", then the
  // handler read it as role 3 and gave it the permission
  describe("ids the guard and the operation read alike", () => {
    it.each(["3.5", "3e1", "0x3"])(
      "POST /v1/roles/%s/permissions answers 400 without the guard or the use case",
      async (roleId) => {
        const response = await supertest(app)
          .post(`/v1/roles/${roleId}/permissions`)
          .send({ permissionId: 7 });

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(
          RolePermissionUseCase.prototype.createRolePermission,
        ).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["3.5", "7"],
      ["3", "7.5"],
      ["3e1", "7"],
    ])(
      "DELETE /v1/roles/%s/permissions/%s answers 400 without the guard or the use case",
      async (roleId, permissionId) => {
        const response = await supertest(app).delete(
          `/v1/roles/${roleId}/permissions/${permissionId}`,
        );

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(
          RolePermissionUseCase.prototype.deleteRolePermission,
        ).not.toHaveBeenCalled();
      },
    );

    it("POST /v1/roles/3/permissions adds the permission to the role it checked", async () => {
      (
        RolePermissionUseCase.prototype.createRolePermission as Mock
      ).mockResolvedValue(new ResponseModel("createRolePermission"));

      await supertest(app)
        .post("/v1/roles/3/permissions")
        .send({ permissionId: "7" });

      expect(allowAll.authorize).toHaveBeenCalledWith(undefined, {
        kind: "add-permission",
        roleId: 3,
        permissionId: 7,
      });
      expect(
        RolePermissionUseCase.prototype.createRolePermission,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ data: new RolePermission(3, 7) }),
      );
    });

    it("GET /v1/roles/3.5/permissions answers 400 without the use case", async () => {
      const response = await supertest(app).get("/v1/roles/3.5/permissions");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(
        RolePermissionUseCase.prototype.queryRolePermissions,
      ).not.toHaveBeenCalled();
    });
  });
});
