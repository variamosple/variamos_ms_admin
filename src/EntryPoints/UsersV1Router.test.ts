import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { User } from "#src/Domain/User/Entity/User.js";
import { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import { UserPasswordUseCase } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { RATE_LIMITS } from "./RateLimits.js";
import type { AccessGuard } from "./requireAccess.js";
import { createUsersRouter } from "./UsersV1Router.js";

vi.mock("#src/Domain/User/UseCase/UserQueryUseCase");
vi.mock("#src/Domain/User/UseCase/UserPasswordUseCase");
vi.mock("#src/Domain/User/UseCase/UserManagementUseCase");

interface CustomRequest {
  user?: { id: string };
}

const mockHasPermissions = vi
  .fn()
  .mockImplementation((_permissions: string[]) => {
    return (
      req: Request & CustomRequest,
      _res: Response,
      next: NextFunction,
    ) => {
      req.user = {
        id: "admin-id",
        name: "Admin User",
        email: "admin@example.com",
        user: "admin",
      };
      next();
    };
  });

// Mock the hasPermissions middleware from security
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions: (permissions: string[]) => mockHasPermissions(permissions),
}));

interface TestApiResponse<T> {
  data: T;
  message?: string;
  recoveryUrl?: string;
}

import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import type { IUserPasswordRepository } from "#src/Domain/User/IUserPasswordRepository.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import type { IUserSignInRepository } from "#src/Domain/User/IUserSignInRepository.js";
import type { UserPasswordUseCaseConfig } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";

const USER_ID = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";

const allowAll = {
  authorize: vi.fn(async () => new ResponseModel<void>("authorizeAccess")),
} satisfies AccessGuard;

describe("UsersV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;
  let permissionsCalls: string[][][];

  // A new router for each test, so that each starts below the limits of the
  // routes (EV-94): a test that reaches one leaves the others untouched
  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    const mockUserQueryUseCase = new UserQueryUseCase(
      mock<IUserRepository & IUserSignInRepository & IUserPasswordRepository>(),
    );
    const mockUserPasswordUseCase = new UserPasswordUseCase({
      repositories: {
        accounts: mock<
          IUserRepository & IUserSignInRepository & IUserPasswordRepository
        >(),
        passwords: mock<
          IUserRepository & IUserSignInRepository & IUserPasswordRepository
        >(),
      },
      mailService: mock<IMailService>(),
      config: mock<UserPasswordUseCaseConfig>(),
      journal: mock<IActivityJournal>(),
      logger: mock<ILogger>(),
    });
    const mockUserManagementUseCase = new UserManagementUseCase(
      {
        accounts: mock<
          IUserRepository & IUserSignInRepository & IUserPasswordRepository
        >(),
        passwords: mock<
          IUserRepository & IUserSignInRepository & IUserPasswordRepository
        >(),
        sessions: mock<ISessionCutoffRepository>(),
      },
      mock<IActivityJournal>(),
      mock<ILogger>(),
    );
    const mockUserRolesRouter = express.Router();
    app.use(
      "/v1/users",
      createUsersRouter({
        userQueryUseCase: mockUserQueryUseCase,
        userPasswordUseCase: mockUserPasswordUseCase,
        userManagementUseCase: mockUserManagementUseCase,
        userRolesRouter: mockUserRolesRouter,
        accessGuard: allowAll,
      }),
    );
    permissionsCalls = [...mockHasPermissions.mock.calls];
  });

  describe("Route Permissions", () => {
    it("should register routes with correct permissions", () => {
      expect(permissionsCalls).toEqual([
        [["users::query"]],
        [["users::query"]],
        [["users::update"]],
        [["users::update"]],
        [["users::update"]],
        [["users::delete"]],
      ]);
    });
  });

  describe("GET /v1/users", () => {
    it("should return 200 and list of users on success", async () => {
      const mockUsers = [
        User.builder()
          .setId("1")
          .setName("User One")
          .setEmail("one@example.com")
          .build(),
        User.builder()
          .setId("2")
          .setName("User Two")
          .setEmail("two@example.com")
          .build(),
      ];
      const expectedResponse = new ResponseModel("queryUsers", {
        message: "Success",
      }).withResponse(mockUsers);

      (UserQueryUseCase.prototype.queryList as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .get("/v1/users")
        .query({ pageNumber: 1, pageSize: 10 });

      const body = response.body as TestApiResponse<User[]>;
      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserQueryUseCase.prototype.queryList).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUsers" }),
      );
      expect(body.data).toHaveLength(2);
      expect(body.data[0]?.id).toBe("1");
    });

    it("lists the first 10 accounts when no page is asked (INF-01)", async () => {
      (UserQueryUseCase.prototype.queryList as Mock).mockResolvedValue(
        new ResponseModel("queryUsers").withResponse([]),
      );

      const response = await supertest(app).get("/v1/users");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserQueryUseCase.prototype.queryList).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ pageNumber: 1, pageSize: 10 }),
        }),
      );
    });

    it("answers 400 to a page of 100,000 accounts (INF-01)", async () => {
      const response = await supertest(app)
        .get("/v1/users")
        .query({ pageSize: 100_000 });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(UserQueryUseCase.prototype.queryList).not.toHaveBeenCalled();
    });

    it("passes the sort of a list column to the query (EV-95)", async () => {
      (UserQueryUseCase.prototype.queryList as Mock).mockResolvedValue(
        new ResponseModel("queryUsers").withResponse([]),
      );

      await supertest(app)
        .get("/v1/users")
        .query({ sortBy: "lastLogin", sortOrder: "desc" });

      expect(UserQueryUseCase.prototype.queryList).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sortBy: "lastLogin",
            sortOrder: "desc",
          }),
        }),
      );
    });

    it("sorts by name, ascending, when the sort is unknown (EV-95)", async () => {
      (UserQueryUseCase.prototype.queryList as Mock).mockResolvedValue(
        new ResponseModel("queryUsers").withResponse([]),
      );

      await supertest(app)
        .get("/v1/users")
        .query({ sortBy: "password", sortOrder: "up" });

      expect(UserQueryUseCase.prototype.queryList).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sortBy: "name", sortOrder: "asc" }),
        }),
      );
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel("queryUsers").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid query",
      );
      (UserQueryUseCase.prototype.queryList as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/v1/users");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(UserQueryUseCase.prototype.queryList).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUsers" }),
      );
    });

    it("should return 500 when query fails with database exception", async () => {
      (UserQueryUseCase.prototype.queryList as Mock).mockRejectedValue(
        new Error("Database Error"),
      );

      const response = await supertest(app).get("/v1/users");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserQueryUseCase.prototype.queryList).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUsers" }),
      );
    });
  });

  describe("GET /v1/users/:userId", () => {
    it("should return 200 and the user detail", async () => {
      const mockUser = User.builder()
        .setId(USER_ID)
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel("queryUserById", {
        message: "Success",
      }).withResponse(mockUser);

      (UserQueryUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get(`/v1/users/${USER_ID}`);

      const body = response.body as TestApiResponse<User>;
      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserQueryUseCase.prototype.queryById).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUserById" }),
      );
      expect(body.data.id).toBe(USER_ID);
    });

    it("should return error status code when queryById fails", async () => {
      const expectedResponse = new ResponseModel("queryUserById").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Not found",
      );
      (UserQueryUseCase.prototype.queryById as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get(`/v1/users/${USER_ID}`);

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserQueryUseCase.prototype.queryById).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUserById" }),
      );
    });

    it("should return 500 when queryById throws exception", async () => {
      (UserQueryUseCase.prototype.queryById as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get(`/v1/users/${USER_ID}`);

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserQueryUseCase.prototype.queryById).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "queryUserById" }),
      );
    });
  });

  describe("POST /v1/users/:userId/recovery-link", () => {
    it("should return 200 and recoveryUrl", async () => {
      const expectedResponse = new ResponseModel("generateRecoveryLink", {
        message: "Success",
      }).withResponse({
        recoveryUrl: "http://localhost:3000/#/reset-password?token=some-token",
      });

      (UserPasswordUseCase.prototype.generateLink as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post(
        `/v1/users/${USER_ID}/recovery-link`,
      );

      const body = response.body as TestApiResponse<{ recoveryUrl: string }>;
      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserPasswordUseCase.prototype.generateLink).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "generateRecoveryLink" }),
      );
      expect(body.data.recoveryUrl).toContain(
        "reset-password?token=some-token",
      );
    });

    it("should return error status code when generateRecoveryLink fails", async () => {
      const expectedResponse = new ResponseModel(
        "generateRecoveryLink",
      ).withError(DomainErrorCodes.ENTITY_NOT_FOUND, "User not found");
      (UserPasswordUseCase.prototype.generateLink as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post(
        `/v1/users/${USER_ID}/recovery-link`,
      );

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserPasswordUseCase.prototype.generateLink).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "generateRecoveryLink" }),
      );
    });

    it("should return 500 when generateRecoveryLink throws exception", async () => {
      (UserPasswordUseCase.prototype.generateLink as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).post(
        `/v1/users/${USER_ID}/recovery-link`,
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserPasswordUseCase.prototype.generateLink).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "generateRecoveryLink" }),
      );
    });

    // EV-144 lot 1 (AUTH-02)
    it("POST /v1/users/<id in capitals>/recovery-link links the account it checked", async () => {
      (UserPasswordUseCase.prototype.generateLink as Mock).mockResolvedValue(
        new ResponseModel("generateRecoveryLink"),
      );

      await supertest(app).post(
        `/v1/users/${USER_ID.toUpperCase()}/recovery-link`,
      );

      expect(allowAll.authorize).toHaveBeenCalledWith("admin-id", {
        kind: "recovery-link",
        userId: USER_ID,
      });
      expect(UserPasswordUseCase.prototype.generateLink).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: USER_ID }),
        }),
      );
    });

    it("refuses the links of an operator past its limit (ADM-N38)", async () => {
      (UserPasswordUseCase.prototype.generateLink as Mock).mockResolvedValue(
        new ResponseModel("generateRecoveryLink").withResponse({
          recoveryUrl: "http://localhost:3000/#/reset-password?token=t",
        }),
      );
      const { limit } = RATE_LIMITS.recoveryLinkPerAccount;
      const statuses: number[] = [];
      for (let i = 0; i <= limit; i++) {
        statuses.push(
          (await supertest(app).post(`/v1/users/${USER_ID}/recovery-link`))
            .status,
        );
      }

      expect(statuses.at(-1)).toBe(HttpStatusCodes.TOO_MANY_REQUESTS);
      expect(UserPasswordUseCase.prototype.generateLink).toHaveBeenCalledTimes(
        statuses.filter((status) => status === HttpStatusCodes.OK).length,
      );
      expect(RATE_LIMITS.recoveryLinkPerAccount).toEqual({
        windowMs: 60 * 60 * 1000,
        limit: 20,
      });
    });
  });

  describe("PUT /v1/users/:userId/disable", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("disableUser", {
        message: "User disabled",
      }).withResponse(null);

      (UserManagementUseCase.prototype.disable as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/disable`);

      expect(response.status).toBe(HttpStatusCodes.OK);
      // The signed-in user is the actor of the activity journal (T-24)
      expect(UserManagementUseCase.prototype.disable).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "disableUser",
          actorId: "admin-id",
        }),
      );
    });

    it("should return error status code when disableUser fails", async () => {
      const expectedResponse = new ResponseModel("disableUser").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "User not found",
      );
      (UserManagementUseCase.prototype.disable as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/disable`);

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserManagementUseCase.prototype.disable).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "disableUser" }),
      );
    });

    it("should return 500 when disableUser throws exception", async () => {
      (UserManagementUseCase.prototype.disable as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/disable`);

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserManagementUseCase.prototype.disable).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "disableUser" }),
      );
    });
  });

  describe("PUT /v1/users/:userId/enable", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("enableUser", {
        message: "User enabled",
      }).withResponse(null);

      (UserManagementUseCase.prototype.enable as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/enable`);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserManagementUseCase.prototype.enable).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "enableUser" }),
      );
    });

    it("should return error status code when enableUser fails", async () => {
      const expectedResponse = new ResponseModel("enableUser").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "User not found",
      );
      (UserManagementUseCase.prototype.enable as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/enable`);

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserManagementUseCase.prototype.enable).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "enableUser" }),
      );
    });

    it("should return 500 when enableUser throws exception", async () => {
      (UserManagementUseCase.prototype.enable as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).put(`/v1/users/${USER_ID}/enable`);

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserManagementUseCase.prototype.enable).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "enableUser" }),
      );
    });
  });

  describe("DELETE /v1/users/:userId", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel("deleteUser", {
        message: "User deleted",
      }).withResponse(null);

      (UserManagementUseCase.prototype.delete as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete(`/v1/users/${USER_ID}`);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserManagementUseCase.prototype.delete).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "deleteUser" }),
      );
    });

    it("should return error status code when deleteUser fails", async () => {
      const expectedResponse = new ResponseModel("deleteUser").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "User not found",
      );
      (UserManagementUseCase.prototype.delete as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).delete(`/v1/users/${USER_ID}`);

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserManagementUseCase.prototype.delete).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "deleteUser" }),
      );
    });

    it("should return 500 when deleteUser throws exception", async () => {
      (UserManagementUseCase.prototype.delete as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).delete(`/v1/users/${USER_ID}`);

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(UserManagementUseCase.prototype.delete).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "deleteUser" }),
      );
    });
  });

  // EV-144 lot 1 (AUTH-02, AUTH-10): the guard and the operation read the
  // same account id, in lower case; what is not a uuid never reaches either
  describe("account ids", () => {
    const UPPER = USER_ID.toUpperCase();

    it.each([
      ["disable", "disable-account"],
      ["enable", "enable-account"],
    ] as const)(
      "PUT /v1/users/<id in capitals>/%s acts on the account it checked",
      async (path, kind) => {
        const operation = UserManagementUseCase.prototype[path] as Mock;
        operation.mockResolvedValue(new ResponseModel(path));

        await supertest(app).put(`/v1/users/${UPPER}/${path}`);

        expect(allowAll.authorize).toHaveBeenCalledWith("admin-id", {
          kind,
          userId: USER_ID,
        });
        expect(operation).toHaveBeenCalledWith(
          expect.objectContaining({ data: USER_ID }),
        );
      },
    );

    it("DELETE /v1/users/<id in capitals> deletes the account it checked", async () => {
      (UserManagementUseCase.prototype.delete as Mock).mockResolvedValue(
        new ResponseModel("deleteUser"),
      );

      await supertest(app).delete(`/v1/users/${UPPER}`);

      expect(allowAll.authorize).toHaveBeenCalledWith("admin-id", {
        kind: "delete-account",
        userId: USER_ID,
      });
      expect(UserManagementUseCase.prototype.delete).toHaveBeenCalledWith(
        expect.objectContaining({ data: USER_ID }),
      );
    });

    it.each([
      ["get", ""],
      ["post", "/recovery-link"],
      ["put", "/disable"],
      ["put", "/enable"],
      ["delete", ""],
    ] as const)(
      "%s /v1/users/<not a uuid>%s answers 400 without the guard or the use case",
      async (method, path) => {
        for (const id of ["abc", `{${USER_ID}}`, USER_ID.replaceAll("-", "")]) {
          const response = await supertest(app)[method](
            `/v1/users/${encodeURIComponent(id)}${path}`,
          );
          expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        }
        expect(allowAll.authorize).not.toHaveBeenCalled();
        expect(UserQueryUseCase.prototype.queryById).not.toHaveBeenCalled();
        expect(
          UserPasswordUseCase.prototype.generateLink,
        ).not.toHaveBeenCalled();
        expect(UserManagementUseCase.prototype.disable).not.toHaveBeenCalled();
        expect(UserManagementUseCase.prototype.enable).not.toHaveBeenCalled();
        expect(UserManagementUseCase.prototype.delete).not.toHaveBeenCalled();
      },
    );
  });
});
