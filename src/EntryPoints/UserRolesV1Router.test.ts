import express from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { UserRole } from "#src/Domain/User/Entity/UserRole.js";
import { UserRoleUseCase } from "#src/Domain/User/UseCase/UserRoleUseCase.js";
import type { AccessGuard } from "./requireAccess.js";
import { createUserRolesRouter } from "./UserRolesV1Router.js";

// Mock dependencies
vi.mock("#src/Domain/User/UseCase/UserRoleUseCase");
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions: () => (_req: unknown, _res: unknown, next: () => void) => {
    next();
  },
}));

import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IUserRoleRepository } from "#src/Domain/User/Repository/IUserRoleRepository.js";

const USER_ID = "1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d";

const allowAll = {
  authorize: vi.fn(async () => new ResponseModel<void>("authorizeAccess")),
} satisfies AccessGuard;

describe("UserRolesV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    const mockUserRoleUseCase = new UserRoleUseCase(
      mock<IUserRoleRepository>(),
      mock<IActivityJournal>(),
    );
    app.use(
      "/v1/users/:userId/roles",
      createUserRolesRouter(mockUserRoleUseCase, allowAll),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /v1/users/:userId/roles", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("queryUserRoles").withResponse(
        [],
      );
      (UserRoleUseCase.prototype.queryUserRoles as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .get("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .query({ pageNumber: 1, pageSize: 10 });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserRoleUseCase.prototype.queryUserRoles).toHaveBeenCalledTimes(1);
      expect(UserRoleUseCase.prototype.queryUserRoles).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUserRoles" }),
      );
    });

    it("ignores the former test header that emptied the account (EV-75)", async () => {
      (UserRoleUseCase.prototype.queryUserRoles as Mock).mockResolvedValue(
        new ResponseModel("queryUserRoles").withResponse([]),
      );

      const response = await supertest(app)
        .get("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .set("x-test-no-user-id", "true");

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel("queryUserRoles").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Query failed",
      );
      (UserRoleUseCase.prototype.queryUserRoles as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query throws an exception", async () => {
      (UserRoleUseCase.prototype.queryUserRoles as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("GET /v1/users/:userId/roles/details", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "queryUserRolesDetails",
      ).withResponse([]);
      (
        UserRoleUseCase.prototype.queryUserRolesDetails as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .get("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/details")
        .query({ pageNumber: 1, pageSize: 10 });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        UserRoleUseCase.prototype.queryUserRolesDetails,
      ).toHaveBeenCalledTimes(1);
      expect(
        UserRoleUseCase.prototype.queryUserRolesDetails,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUserRolesDetails" }),
      );
    });

    it("should return error status code when query details fails", async () => {
      const expectedResponse = new ResponseModel(
        "queryUserRolesDetails",
      ).withError(DomainErrorCodes.INVALID_INPUT, "Query details failed");
      (
        UserRoleUseCase.prototype.queryUserRolesDetails as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/details",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query details throws an exception", async () => {
      (
        UserRoleUseCase.prototype.queryUserRolesDetails as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).get(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/details",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /v1/users/:userId/roles", () => {
    it("should return 201 on success", async () => {
      const mockUserRole = new UserRole(
        "1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d",
        2,
      );
      const expectedResponse = new ResponseModel("createUserRole").withResponse(
        mockUserRole,
      );
      (UserRoleUseCase.prototype.createUserRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({ roleId: 2 });

      expect(response.status).toBe(HttpStatusCodes.CREATED);
      expect(UserRoleUseCase.prototype.createUserRole).toHaveBeenCalledTimes(1);
      expect(UserRoleUseCase.prototype.createUserRole).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "createUserRole" }),
      );
    });

    it("should return 400 when roleId is missing or invalid", async () => {
      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({});

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 when roleId is not a number", async () => {
      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({ roleId: "abc" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    // Number([5]) is 5: a list passed the id checks of the access guard
    // and of the route, and reached the use case (EV-97 lot 6b)
    it("refuses a role id sent as a list, before the use case", async () => {
      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({ roleId: [5] });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe('The field "roleId" is invalid.');
      expect(UserRoleUseCase.prototype.createUserRole).not.toHaveBeenCalled();
    });

    it("should return error status code when create fails", async () => {
      const expectedResponse = new ResponseModel("createUserRole").withError(
        DomainErrorCodes.DUPLICATE_ENTITY,
        "Conflict",
      );
      (UserRoleUseCase.prototype.createUserRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({ roleId: 2 });

      expect(response.status).toBe(HttpStatusCodes.CONFLICT);
    });

    it("should return 500 when create throws an exception", async () => {
      (UserRoleUseCase.prototype.createUserRole as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles")
        .send({ roleId: 2 });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("DELETE /v1/users/:userId/roles/:roleId", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("deleteUserRole").withResponse(
        null,
      );
      (UserRoleUseCase.prototype.deleteUserRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/2",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserRoleUseCase.prototype.deleteUserRole).toHaveBeenCalledTimes(1);
      expect(UserRoleUseCase.prototype.deleteUserRole).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "deleteUserRole" }),
      );
    });

    it("should return 400 when roleId is invalid", async () => {
      const response = await supertest(app).delete(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/invalid-id",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return error status code when delete fails", async () => {
      const expectedResponse = new ResponseModel("deleteUserRole").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (UserRoleUseCase.prototype.deleteUserRole as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/2",
      );

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should return 500 when delete throws an exception", async () => {
      (UserRoleUseCase.prototype.deleteUserRole as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).delete(
        "/v1/users/1c3e5a7b-2d4f-4a6b-8c0d-9e1f2a3b4c5d/roles/2",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  // EV-144 lot 1 (AUTH-01, AUTH-02): the guard and the operation read the
  // same role and account; "3.5" was checked as nothing and removed role 3
  describe("ids the guard and the operation read alike", () => {
    it.each(["3.5", "3e1", "0x3"])(
      "DELETE /v1/users/:userId/roles/%s answers 400 without the guard or the use case",
      async (roleId) => {
        const response = await supertest(app).delete(
          `/v1/users/${USER_ID}/roles/${roleId}`,
        );

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(UserRoleUseCase.prototype.deleteUserRole).not.toHaveBeenCalled();
      },
    );

    it.each(["3.5", "3e1"])(
      "POST /v1/users/:userId/roles with roleId %s answers 400 without the use case",
      async (roleId) => {
        const response = await supertest(app)
          .post(`/v1/users/${USER_ID}/roles`)
          .send({ roleId });

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(UserRoleUseCase.prototype.createUserRole).not.toHaveBeenCalled();
      },
    );

    it("DELETE /v1/users/<id in capitals>/roles/3 removes the role it checked", async () => {
      (UserRoleUseCase.prototype.deleteUserRole as Mock).mockResolvedValue(
        new ResponseModel("deleteUserRole"),
      );

      await supertest(app).delete(`/v1/users/${USER_ID.toUpperCase()}/roles/3`);

      expect(allowAll.authorize).toHaveBeenCalledWith(undefined, {
        kind: "remove-role",
        userId: USER_ID,
        roleId: 3,
      });
      expect(UserRoleUseCase.prototype.deleteUserRole).toHaveBeenCalledWith(
        expect.objectContaining({ data: new UserRole(USER_ID, 3) }),
      );
    });

    it("POST /v1/users/<id in capitals>/roles assigns the role it checked", async () => {
      (UserRoleUseCase.prototype.createUserRole as Mock).mockResolvedValue(
        new ResponseModel("createUserRole"),
      );

      await supertest(app)
        .post(`/v1/users/${USER_ID.toUpperCase()}/roles`)
        .send({ roleId: "3" });

      expect(allowAll.authorize).toHaveBeenCalledWith(undefined, {
        kind: "assign-role",
        userId: USER_ID,
        roleId: 3,
      });
      expect(UserRoleUseCase.prototype.createUserRole).toHaveBeenCalledWith(
        expect.objectContaining({ data: new UserRole(USER_ID, 3) }),
      );
    });

    it("GET /v1/users/<not a uuid>/roles answers 400 without the use case", async () => {
      const response = await supertest(app).get("/v1/users/abc/roles");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(UserRoleUseCase.prototype.queryUserRoles).not.toHaveBeenCalled();
    });
  });
});
