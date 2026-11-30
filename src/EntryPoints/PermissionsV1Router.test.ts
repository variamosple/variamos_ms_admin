import express from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { PermissionUseCase } from "#src/Domain/Permission/UseCase/PermissionUseCase.js";
import { createPermissionsRouter } from "./PermissionsV1Router.js";
import type { AccessGuard } from "./requireAccess.js";

// Mock dependencies
vi.mock("#src/Domain/Permission/UseCase/PermissionUseCase");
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
import type { IPermissionRepository } from "#src/Domain/Permission/Repository/IPermissionRepository.js";

const accessGuard = {
  authorize: vi.fn(async () => new ResponseModel<void>("authorizeAccess")),
} satisfies AccessGuard;

describe("PermissionsV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    const mockPermissionUseCase = new PermissionUseCase(
      mock<IPermissionRepository>(),
      mock<IActivityJournal>(),
    );
    app.use(
      "/v1/permissions",
      createPermissionsRouter(mockPermissionUseCase, accessGuard),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /v1/permissions", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "queryPermissions",
      ).withResponse([]);
      (PermissionUseCase.prototype.queryPermissions as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .get("/v1/permissions")
        .query({ pageNumber: 1, pageSize: 10 });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        PermissionUseCase.prototype.queryPermissions,
      ).toHaveBeenCalledTimes(1);
      expect(
        PermissionUseCase.prototype.queryPermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryPermissions" }),
      );
    });

    it("passes the search and a known sort to the use case (EV-32)", async () => {
      (PermissionUseCase.prototype.queryPermissions as Mock).mockResolvedValue(
        new ResponseModel("queryPermissions").withResponse([]),
      );

      await supertest(app)
        .get("/v1/permissions")
        .query({ name: "17", sortBy: "id", sortOrder: "desc" });

      expect(
        PermissionUseCase.prototype.queryPermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: "17",
            sortBy: "id",
            sortOrder: "desc",
          }),
        }),
      );
    });

    it("sorts by name, ascending, when the sort is unknown (EV-32)", async () => {
      (PermissionUseCase.prototype.queryPermissions as Mock).mockResolvedValue(
        new ResponseModel("queryPermissions").withResponse([]),
      );

      await supertest(app)
        .get("/v1/permissions")
        .query({ sortBy: "name; DROP TABLE permission", sortOrder: "up" });

      expect(
        PermissionUseCase.prototype.queryPermissions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sortBy: "name", sortOrder: "asc" }),
        }),
      );
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel("queryPermissions").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Query failed",
      );
      (PermissionUseCase.prototype.queryPermissions as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/permissions");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query throws an exception", async () => {
      (PermissionUseCase.prototype.queryPermissions as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/permissions");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryPermissions" }),
      );
    });
  });

  describe("POST /v1/permissions", () => {
    it("should return 200 on success", async () => {
      const mockPerm = new Permission(1, "test::perm");
      const expectedResponse = new ResponseModel(
        "createPermission",
      ).withResponse(mockPerm);
      (PermissionUseCase.prototype.createPermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/permissions")
        .send({ name: "test::perm" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        PermissionUseCase.prototype.createPermission,
      ).toHaveBeenCalledTimes(1);
      expect(
        PermissionUseCase.prototype.createPermission,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "createPermission" }),
      );
    });

    it("should return 400 when name is missing", async () => {
      const response = await supertest(app).post("/v1/permissions").send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when create fails", async () => {
      const expectedResponse = new ResponseModel("createPermission").withError(
        DomainErrorCodes.DUPLICATE_ENTITY,
        "Conflict",
      );
      (PermissionUseCase.prototype.createPermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/permissions")
        .send({ name: "users::conflict" });

      expect(response.status).toBe(HttpStatusCodes.CONFLICT);
    });

    it("should return 500 when create throws an exception", async () => {
      (PermissionUseCase.prototype.createPermission as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/v1/permissions")
        .send({ name: "users::exception" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "createPermission" }),
      );
    });
  });

  describe("DELETE /v1/permissions/:permissionId", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "deletePermission",
      ).withResponse(null);
      (PermissionUseCase.prototype.deletePermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        PermissionUseCase.prototype.deletePermission,
      ).toHaveBeenCalledTimes(1);
      expect(
        PermissionUseCase.prototype.deletePermission,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "deletePermission" }),
      );
    });

    it("should return 400 when permissionId is invalid", async () => {
      const response = await supertest(app).delete(
        "/v1/permissions/invalid-id",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when delete fails", async () => {
      const expectedResponse = new ResponseModel("deletePermission").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (PermissionUseCase.prototype.deletePermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when delete throws an exception", async () => {
      (PermissionUseCase.prototype.deletePermission as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).delete("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "deletePermission" }),
      );
    });
  });

  describe("GET /v1/permissions/:permissionId", () => {
    it("should return 200 on success", async () => {
      const mockPerm = new Permission(123, "test::perm");
      const expectedResponse = new ResponseModel(
        "queryPermissionById",
      ).withResponse(mockPerm);
      (PermissionUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(PermissionUseCase.prototype.queryById).toHaveBeenCalledTimes(1);
      expect(PermissionUseCase.prototype.queryById).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryPermissionById" }),
      );
    });

    it("should return 400 when permissionId is invalid", async () => {
      const response = await supertest(app).get("/v1/permissions/invalid-id");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when queryById fails", async () => {
      const expectedResponse = new ResponseModel(
        "queryPermissionById",
      ).withError(DomainErrorCodes.ENTITY_NOT_FOUND, "Not found");
      (PermissionUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when queryById throws an exception", async () => {
      (PermissionUseCase.prototype.queryById as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/permissions/123");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryPermissionById" }),
      );
    });
  });

  describe("PUT /v1/permissions/:permissionId", () => {
    it("should return 200 on success", async () => {
      const mockPerm = new Permission(123, "updated::perm");
      const expectedResponse = new ResponseModel(
        "updatePermission",
      ).withResponse(mockPerm);
      (PermissionUseCase.prototype.updatePermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .put("/v1/permissions/123")
        .send({ name: "updated::perm" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        PermissionUseCase.prototype.updatePermission,
      ).toHaveBeenCalledTimes(1);
      expect(
        PermissionUseCase.prototype.updatePermission,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "updatePermission" }),
      );
    });

    it("should return 400 when permissionId is invalid", async () => {
      const response = await supertest(app)
        .put("/v1/permissions/invalid-id")
        .send({ name: "test::perm" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 when name is missing", async () => {
      const response = await supertest(app).put("/v1/permissions/123").send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when update fails", async () => {
      const expectedResponse = new ResponseModel("updatePermission").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (PermissionUseCase.prototype.updatePermission as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .put("/v1/permissions/123")
        .send({ name: "test::perm" });

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when update throws an exception", async () => {
      (PermissionUseCase.prototype.updatePermission as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .put("/v1/permissions/123")
        .send({ name: "test::perm" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "updatePermission" }),
      );
    });
  });

  // EV-144 lot 1 (AUTH-03): renaming a permission into the top one, or
  // deleting the top one, needed only permissions::update or ::delete
  describe("hierarchy of the permission routes", () => {
    const refusal = new ResponseModel<void>("authorizeAccess").withError(
      DomainErrorCodes.FORBIDDEN,
      "Only accounts that can create permissions can rename or delete one.",
    );

    it("PUT /v1/permissions/7 is checked by the hierarchy, then renames it", async () => {
      (PermissionUseCase.prototype.updatePermission as Mock).mockResolvedValue(
        new ResponseModel("updatePermission"),
      );

      const response = await supertest(app)
        .put("/v1/permissions/7")
        .send({ name: "users::query" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(accessGuard.authorize).toHaveBeenCalledWith(undefined, {
        kind: "update-permission",
        permissionId: 7,
      });
    });

    it("DELETE /v1/permissions/7 is checked by the hierarchy, then deletes it", async () => {
      (PermissionUseCase.prototype.deletePermission as Mock).mockResolvedValue(
        new ResponseModel("deletePermission"),
      );

      const response = await supertest(app).delete("/v1/permissions/7");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(accessGuard.authorize).toHaveBeenCalledWith(undefined, {
        kind: "delete-permission",
        permissionId: 7,
      });
    });

    it("PUT /v1/permissions/7 answers 403 when the hierarchy refuses, without renaming", async () => {
      accessGuard.authorize.mockResolvedValueOnce(refusal);

      const response = await supertest(app)
        .put("/v1/permissions/7")
        .send({ name: "permissions::create" });

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
      expect(
        PermissionUseCase.prototype.updatePermission,
      ).not.toHaveBeenCalled();
    });

    it("DELETE /v1/permissions/7 answers 403 when the hierarchy refuses, without deleting", async () => {
      accessGuard.authorize.mockResolvedValueOnce(refusal);

      const response = await supertest(app).delete("/v1/permissions/7");

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
      expect(
        PermissionUseCase.prototype.deletePermission,
      ).not.toHaveBeenCalled();
    });

    it.each([
      ["put", "7.5"],
      ["delete", "7.5"],
      ["put", "7e1"],
      ["delete", "7e1"],
    ] as const)(
      "%s /v1/permissions/%s answers 400 without the guard or the use case",
      async (method, permissionId) => {
        const response = await supertest(app)
          [method](`/v1/permissions/${permissionId}`)
          .send({ name: "users::query" });

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(accessGuard.authorize).not.toHaveBeenCalled();
        expect(
          PermissionUseCase.prototype.updatePermission,
        ).not.toHaveBeenCalled();
        expect(
          PermissionUseCase.prototype.deletePermission,
        ).not.toHaveBeenCalled();
      },
    );
  });
});
