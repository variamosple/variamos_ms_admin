import express from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Role } from "#src/Domain/Role/Entity/Role.js";
import { RoleManagementUseCase } from "#src/Domain/Role/UseCase/RoleManagementUseCase.js";
import { RoleQueryUseCase } from "#src/Domain/Role/UseCase/RoleQueryUseCase.js";
import { createRolesRouter } from "./RolesV1Router.js";
import type { AccessGuard } from "./requireAccess.js";

// Mock dependencies
vi.mock("#src/Domain/Role/UseCase/RoleQueryUseCase");
vi.mock("#src/Domain/Role/UseCase/RoleManagementUseCase");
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
import type { IRoleRepository } from "#src/Domain/Role/Repository/IRoleRepository.js";

const allowAll = {
  authorize: vi.fn(async () => new ResponseModel<void>("authorizeAccess")),
} satisfies AccessGuard;

describe("RolesV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    const mockRoleQueryUseCase = new RoleQueryUseCase(mock<IRoleRepository>());
    const mockRoleManagementUseCase = new RoleManagementUseCase(
      mock<IRoleRepository>(),
      mock<IActivityJournal>(),
    );
    const mockRolePermissionsRouter = express.Router();
    app.use(
      "/v1/roles",
      createRolesRouter(
        mockRoleManagementUseCase,
        mockRoleQueryUseCase,
        mockRolePermissionsRouter,
        allowAll,
      ),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /v1/roles", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("queryRoles").withResponse([]);
      (RoleQueryUseCase.prototype.queryRoles as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .get("/v1/roles")
        .query({ pageNumber: 1, pageSize: 10 });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(RoleQueryUseCase.prototype.queryRoles).toHaveBeenCalledTimes(1);
      expect(RoleQueryUseCase.prototype.queryRoles).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryRoles" }),
      );
    });

    it("passes the sort by id or name to the query (EV-95)", async () => {
      (RoleQueryUseCase.prototype.queryRoles as Mock).mockResolvedValue(
        new ResponseModel("queryRoles").withResponse([]),
      );

      await supertest(app)
        .get("/v1/roles")
        .query({ sortBy: "id", sortOrder: "desc" });

      expect(RoleQueryUseCase.prototype.queryRoles).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sortBy: "id", sortOrder: "desc" }),
        }),
      );
    });

    it("sorts by name, ascending, when the sort is unknown (EV-95)", async () => {
      (RoleQueryUseCase.prototype.queryRoles as Mock).mockResolvedValue(
        new ResponseModel("queryRoles").withResponse([]),
      );

      await supertest(app)
        .get("/v1/roles")
        .query({ sortBy: "name; DROP TABLE role", sortOrder: "up" });

      expect(RoleQueryUseCase.prototype.queryRoles).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sortBy: "name", sortOrder: "asc" }),
        }),
      );
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel("queryRoles").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Query failed",
      );
      (RoleQueryUseCase.prototype.queryRoles as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/roles");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query throws an exception", async () => {
      (RoleQueryUseCase.prototype.queryRoles as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/roles");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryRoles" }),
      );
    });
  });

  describe("POST /v1/roles", () => {
    it("should return 201 on success", async () => {
      const mockRole = new Role(1, "Test role");
      const expectedResponse = new ResponseModel("createRole").withResponse(
        mockRole,
      );
      (RoleManagementUseCase.prototype.createRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/roles")
        .send({ name: "Test role" });

      expect(response.status).toBe(HttpStatusCodes.CREATED);
      expect(RoleManagementUseCase.prototype.createRole).toHaveBeenCalledTimes(
        1,
      );
      expect(
        RoleManagementUseCase.prototype.createRole,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "createRole" }),
      );
    });

    it("should return 400 when name is missing", async () => {
      const response = await supertest(app).post("/v1/roles").send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when create fails", async () => {
      const expectedResponse = new ResponseModel("createRole").withError(
        DomainErrorCodes.DUPLICATE_ENTITY,
        "Conflict",
      );
      (RoleManagementUseCase.prototype.createRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/roles")
        .send({ name: "Conflict" });

      expect(response.status).toBe(HttpStatusCodes.CONFLICT);
    });

    it("should return 500 when create throws an exception", async () => {
      (RoleManagementUseCase.prototype.createRole as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/v1/roles")
        .send({ name: "Exception" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "createRole" }),
      );
    });
  });

  describe("DELETE /v1/roles/:roleId", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("deleteRole").withResponse(
        null,
      );
      (RoleManagementUseCase.prototype.deleteRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(RoleManagementUseCase.prototype.deleteRole).toHaveBeenCalledTimes(
        1,
      );
      expect(
        RoleManagementUseCase.prototype.deleteRole,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "deleteRole" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app).delete("/v1/roles/invalid-id");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when delete fails", async () => {
      const expectedResponse = new ResponseModel("deleteRole").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (RoleManagementUseCase.prototype.deleteRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when delete throws an exception", async () => {
      (RoleManagementUseCase.prototype.deleteRole as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).delete("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "deleteRole" }),
      );
    });
  });

  describe("GET /v1/roles/:roleId", () => {
    it("should return 200 on success", async () => {
      const mockRole = new Role(123, "Test role");
      const expectedResponse = new ResponseModel("queryRoleById").withResponse(
        mockRole,
      );
      (RoleQueryUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(RoleQueryUseCase.prototype.queryById).toHaveBeenCalledTimes(1);
      expect(RoleQueryUseCase.prototype.queryById).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryRoleById" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app).get("/v1/roles/invalid-id");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when queryById fails", async () => {
      const expectedResponse = new ResponseModel("queryRoleById").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (RoleQueryUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when queryById throws an exception", async () => {
      (RoleQueryUseCase.prototype.queryById as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/roles/123");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryRoleById" }),
      );
    });
  });

  describe("PUT /v1/roles/:roleId", () => {
    it("should return 200 on success", async () => {
      const mockRole = new Role(123, "Updated role");
      const expectedResponse = new ResponseModel("updateRole").withResponse(
        mockRole,
      );
      (RoleManagementUseCase.prototype.updateRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .put("/v1/roles/123")
        .send({ name: "Updated role" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(RoleManagementUseCase.prototype.updateRole).toHaveBeenCalledTimes(
        1,
      );
      expect(
        RoleManagementUseCase.prototype.updateRole,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "updateRole" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app)
        .put("/v1/roles/invalid-id")
        .send({ name: "Test" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 when name is missing", async () => {
      const response = await supertest(app).put("/v1/roles/123").send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when update fails", async () => {
      const expectedResponse = new ResponseModel("updateRole").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (RoleManagementUseCase.prototype.updateRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .put("/v1/roles/123")
        .send({ name: "Test" });

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when update throws an exception", async () => {
      (RoleManagementUseCase.prototype.updateRole as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .put("/v1/roles/123")
        .send({ name: "Test" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "updateRole" }),
      );
    });
  });

  // EV-144 lot 1 (AUTH-01): the guard skipped "3.5", then the handler read
  // it as role 3 and renamed it
  describe("ids the guard and the operation read alike", () => {
    it.each(["3.5", "3e1"])(
      "PUT /v1/roles/%s answers 400 without the guard or the use case",
      async (roleId) => {
        const response = await supertest(app)
          .put(`/v1/roles/${roleId}`)
          .send({ name: "Renamed" });

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(
          RoleManagementUseCase.prototype.updateRole,
        ).not.toHaveBeenCalled();
      },
    );

    it.each(["3.5", "3e1"])(
      "DELETE /v1/roles/%s answers 400 without the guard or the use case",
      async (roleId) => {
        const response = await supertest(app).delete(`/v1/roles/${roleId}`);

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(
          RoleManagementUseCase.prototype.deleteRole,
        ).not.toHaveBeenCalled();
      },
    );

    it("GET /v1/roles/3.5 answers 400 without the use case", async () => {
      const response = await supertest(app).get("/v1/roles/3.5");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(RoleQueryUseCase.prototype.queryById).not.toHaveBeenCalled();
    });

    it("PUT /v1/roles/3 renames the role it checked", async () => {
      (RoleManagementUseCase.prototype.updateRole as Mock).mockResolvedValue(
        new ResponseModel("updateRole"),
      );

      await supertest(app).put("/v1/roles/3").send({ name: "Renamed" });

      expect(allowAll.authorize).toHaveBeenCalledWith(undefined, {
        kind: "update-role",
        roleId: 3,
      });
      expect(RoleManagementUseCase.prototype.updateRole).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: 3, name: "Renamed" }),
        }),
      );
    });
  });
});
