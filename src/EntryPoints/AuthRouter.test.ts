import { type Mock, onTestFinished } from "vitest";

// Mock google-auth-library as a standard class to bypass Vitest restoreMocks: true
vi.mock("google-auth-library", () => {
  return {
    OAuth2Client: class {
      public verifyIdToken({ idToken }: { idToken: string }) {
        if (idToken === "invalid-token") {
          return Promise.reject(new Error("Invalid ID token"));
        }
        return Promise.resolve({
          getPayload: () => {
            if (idToken === "empty-payload-token") {
              return undefined;
            }
            return {
              sub: "google-sub-john",
              name: "John Doe",
              email: "john@example.com",
              email_verified: idToken !== "unverified-token",
            };
          },
        });
      }
    },
  };
});

vi.mock("./errorMapper", async () => {
  const actual =
    await vi.importActual<typeof import("./errorMapper.js")>(
      "./errorMapper.js",
    );
  return {
    ...actual,
    mapDomainErrorToHttpStatus: vi.fn(),
  };
});

import {
  createJwt,
  getToken,
  hasPermissions,
  isSessionExpired,
  ResponseModel as SecurityResponseModel,
  type SessionInfo,
  sessionInfoToSessionUser,
  validateToken,
} from "@variamosple/variamos-security";
import cookieParser from "cookie-parser";
import express from "express";
import supertest from "supertest";
import { mock } from "vitest-mock-extended";
import EnvVars from "#src/common/EnvVars.js";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import logger from "#src/common/logger.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { MfaSignInUseCase } from "#src/Domain/Mfa/UseCase/MfaSignInUseCase.js";
import type { IGuestRoleRepository } from "#src/Domain/Role/Repository/IGuestRoleRepository.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { IUserPasswordRepository } from "#src/Domain/User/IUserPasswordRepository.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import type { IUserSignInRepository } from "#src/Domain/User/IUserSignInRepository.js";
import type { IGuestSecretRepository } from "#src/Domain/User/Repository/IGuestSecretRepository.js";
import type { AccountPasswordService } from "#src/Domain/User/Service/AccountPasswordService.js";
import { UserAuthUseCase } from "#src/Domain/User/UseCase/UserAuthUseCase.js";
import { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import {
  UserPasswordUseCase,
  type UserPasswordUseCaseConfig,
} from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { AUTH_ROUTE, createAuthRouter } from "./AuthRouter.js";
import { audienceHostOf } from "./AuthSessionRoutes.js";

/** Accounts of these tests have no second factor. */
const noMfaSignIn = {
  begin: async () => null,
} as unknown as MfaSignInUseCase;

import type { IAccessJournal } from "#src/Domain/Activity/IAccessJournal.js";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { webSettingsFromEnv } from "#src/webSettings.js";
import type { AuthWebSettings } from "./authWeb.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";

// The settings of the test environment; a test may change one of them
// Google sign-in is refused without a client identifier (AUTH-17)
const web: AuthWebSettings = {
  ...webSettingsFromEnv().auth,
  googleClientId: "test-google-client",
};

// Google posts the same random value as a cookie of our domain and in the
// body; the callback refuses a sign-in without it (EV-70 lot 5)
const GOOGLE_CSRF = "csrf-from-google";
const googleCsrfCookie = `g_csrf_token=${GOOGLE_CSRF}`;

// The access journal is checked by its own tests (T-24)
const accessJournal = mock<IAccessJournal>();

// Errors must be logged as text built by describeError, never as full
// objects (`logger.err(error, true)` dumps the SQL and values of the error).
// What the error log shows: an error line, and whether a stack was asked for
function errorLogOf(spy: { mock: { calls: unknown[][] } }) {
  const calls = spy.mock.calls;
  return {
    errorLine: calls.some(
      ([content]) => typeof content === "string" && /^\w*Error: /.test(content),
    ),
    withStack: calls.some((call) => call[1] === true),
  };
}

const SAFE_ERROR_LOG = { errorLine: true, withStack: false };

// A guest kept by the browser, and the secret the admin handed to it (SEC-14)
const GUEST_ID = "6f1c2e8a-3b4d-4c5e-9f60-718293a4b5c6";
const GUEST_SECRET = "secret-handed-to-the-guest";

// The page to go back to is set from a page of an allowed origin (FRS-22)
const REDIRECT_CALLER = "https://allowed-origin.com";

// Mock other dependencies
vi.mock("#src/Domain/User/UseCase/UserAuthUseCase");
vi.mock("#src/Domain/User/UseCase/UserPasswordUseCase");
vi.mock("#src/Domain/User/UseCase/UserManagementUseCase");
vi.mock("#src/Domain/User/UseCase/UserQueryUseCase");
vi.mock("@variamosple/variamos-security", async () => {
  const actual = await vi.importActual<
    typeof import("@variamosple/variamos-security")
  >("@variamosple/variamos-security");
  return {
    ...actual,
    getToken: vi.fn(),
    validateToken: vi.fn(),
    isSessionExpired: vi.fn(),
    sessionInfoToSessionUser: vi.fn(),
    // A signed token, as the real one: the session code measures it (EV-129)
    createJwt: vi.fn().mockResolvedValue("signed-token"),
    hasPermissions: vi
      .fn()
      .mockImplementation(
        (_permissions?: string[], _roles?: string[]) =>
          (
            req: express.Request,
            _res: express.Response,
            next: express.NextFunction,
          ) => {
            req.user = {
              id: "user-123",
              name: "John Doe",
              email: "john@example.com",
              user: "john",
              roles: ["guest"],
              permissions: ["my-account::query", "my-account::update"],
            };
            next();
            return Promise.resolve();
          },
      ),
  };
});

interface SessionUserMock {
  id: string;
  name: string;
  user: string;
  email: string;
}

interface TestSessionApiResponse {
  data: {
    user: SessionUserMock;
  };
}

function parseCookies(response: supertest.Response): string[] {
  const rawCookies = response.headers["set-cookie"] as
    | string
    | string[]
    | undefined;
  if (!rawCookies) {
    return [];
  }
  return Array.isArray(rawCookies) ? rawCookies : [rawCookies];
}

// Allows these origins for one test only (EV-75: the list is exact)
const allowOrigins = (origins: string[]) => {
  const original = EnvVars.CORS.AllowedOrigins;
  Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
    value: origins,
    configurable: true,
  });
  onTestFinished(() => {
    Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
      value: original,
      configurable: true,
    });
  });
};

describe("AuthRouter Integration Tests - Fixed OAuth Mocks", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(cookieParser("secret"));
    const mockUserAuthUseCase = new UserAuthUseCase({
      userRepository: mock<
        IUserRepository & IUserSignInRepository & IUserPasswordRepository
      >(),
      roleRepository: mock<IGuestRoleRepository>(),
      guestSecrets: mock<IGuestSecretRepository>(),
      logger: mock<ILogger>(),
      mailService: mock<IMailService>(),
      config: { adminHomeUri: "https://app.example.com" },
      accountPasswords: mock<AccountPasswordService>(),
    });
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
    const mockUserQueryUseCase = new UserQueryUseCase(
      mock<IUserRepository & IUserSignInRepository & IUserPasswordRepository>(),
    );
    app.use(
      AUTH_ROUTE,
      createAuthRouter({
        userAuthUseCase: mockUserAuthUseCase,
        userPasswordUseCase: mockUserPasswordUseCase,
        userManagementUseCase: mockUserManagementUseCase,
        userQueryUseCase: mockUserQueryUseCase,
        mfaSignIn: noMfaSignIn,
        accessJournal,
        web,
      }),
    );
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // clearAllMocks keeps what a test made these answer (a refused signature,
    // a token that throws): each test starts from none of it (EV-94)
    vi.mocked(getToken).mockReset();
    vi.mocked(validateToken).mockReset();
    vi.mocked(isSessionExpired).mockReset();
    vi.mocked(sessionInfoToSessionUser).mockReset();
    vi.mocked(createJwt).mockReset().mockResolvedValue("signed-token");
    const actualErrorMapper =
      await vi.importActual<typeof import("./errorMapper.js")>(
        "./errorMapper.js",
      );
    vi.mocked(mapDomainErrorToHttpStatus).mockImplementation(
      actualErrorMapper.mapDomainErrorToHttpStatus as typeof mapDomainErrorToHttpStatus,
    );

    vi.mocked(hasPermissions).mockImplementation(
      (_permissions?: string[], _roles?: string[]) =>
        (
          req: express.Request,
          _res: express.Response,
          next: express.NextFunction,
        ) => {
          req.user = {
            id: "user-123",
            name: "John Doe",
            email: "john@example.com",
            user: "john",
            roles: ["guest"],
            permissions: ["my-account::query", "my-account::update"],
          };
          next();
          return Promise.resolve();
        },
    );
  });

  describe("AUTH_ROUTE Constant", () => {
    it("should be exactly /auth", () => {
      expect(AUTH_ROUTE).toBe("/auth");
    });
  });

  describe("GET /auth/session-info", () => {
    it("should return 200 and session details if valid", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as TestSessionApiResponse;
      expect(body.data.user).toEqual(sessionUser);
    });

    it("should return error code if validationResponse has error", async () => {
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withError(HttpStatusCodes.UNAUTHORIZED, "Invalid Token");
      vi.mocked(getToken).mockReturnValue("bad-token");
      vi.mocked(validateToken).mockResolvedValue(validationResponse);

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(response.body.message).toBe("Invalid Token");
    });

    it("should return 401 if session is expired", async () => {
      const mockToken = "expired-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: 1000,
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(response.body.message).toBe(
        "Your session has expired, please log in again.",
      );
    });

    it("should return 401 if user is missing iat during expired check", async () => {
      const mockUserPayload = { sub: "user-123", exp: 1000 } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      vi.mocked(getToken).mockReturnValue("expired-token-no-iat");
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it("should return 401 when session-info logic throws an exception (AuthRouter handles this as 401)", async () => {
      vi.mocked(getToken).mockImplementation(() => {
        throw new Error("Unexpected error");
      });

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it("should handle external allowed redirect origin and set secure SameSite none cookie", async () => {
      // Mock AllowedOrigins to authorize allowed-origin.com
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        aud: "allowed-origin.com",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=http://allowed-origin.com/dashboard"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      const redirectToCookie = cookies.find((c) => c.includes("redirectTo="));
      expect(redirectToCookie).toBeDefined();
      expect(redirectToCookie?.includes("redirectTo=;")).toBe(true);
      expect(
        redirectToCookie?.includes("Max-Age=0") ||
          !redirectToCookie?.includes("Max-Age="),
      ).toBe(true);
      expect(
        cookies.some(
          (c) => c.includes("SameSite=None") && c.includes("Secure"),
        ),
      ).toBe(true);

      // Restore AllowedOrigins
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("never gives back a javascript: redirect, whose origin reads null", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        aud: "allowed-origin.com",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=javascript:alert(document.cookie)"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as TestSessionApiResponse & {
        data: { redirect?: string };
      };
      expect(body.data.redirect).toBeUndefined();
    });

    it("should handle invalid url throwing error in getUrl and return undefined redirect", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=not-a-valid-url"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as TestSessionApiResponse & {
        data: { redirect?: string };
      };
      expect(body.data.redirect).toBeUndefined();
    });

    it("should handle session user payload with missing roles defaulting to empty array", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      const mockDomainUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setUser("john")
        .setEmail("john@example.com")
        .setRoles([])
        .setPermissions([])
        .build();

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        new ResponseModel<User>("getSessionInfo").withResponse(mockDomainUser),
      );

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserQueryUseCase.prototype.sessionUser).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "getSessionInfo",
          data: "user-123",
        }),
      );
    });

    it("should ignore disallowed redirect origin", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=http://disallowed-origin.com/dashboard"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should handle local redirect origin and not set SameSite none or append token", async () => {
      // The page to go back to is on the local interface
      allowOrigins(["http://localhost:3000"]);
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("John Doe").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        refreshedResponse,
      );
      vi.mocked(createJwt).mockResolvedValue("new-jwt-token");

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=http://localhost:3000/dashboard"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as {
        data: { redirect: string; authToken?: string };
      };
      expect(body.data.redirect).toBe("http://localhost:3000/dashboard");
      // Local redirects must NOT expose the authToken in the body
      expect(body.data.authToken).toBeUndefined();

      const cookies = parseCookies(response);

      // The refreshed authToken cookie must have SameSite=Strict (not None)
      const authCookie = cookies.find((c) => c.includes("authToken="));
      expect(authCookie).toBeDefined();
      expect(authCookie?.includes("SameSite=Strict")).toBe(true);
    });

    it("should refresh guest user session successfully if guest role is found", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["guest"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "Guest User",
        user: "guest",
        email: "guest@example.com",
        roles: ["guest"],
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("Guest User").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserAuthUseCase.prototype.getGuestData as Mock).mockResolvedValue(
        refreshedResponse,
      );

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 401 if refreshedUser yields an errorCode", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["guest"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "Guest User",
        user: "guest",
        email: "guest@example.com",
        roles: ["guest"],
      };
      const refreshedResponse = new ResponseModel("getSessionInfo").withError(
        DomainErrorCodes.UNAUTHORIZED_ACCESS,
        "Expired",
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserAuthUseCase.prototype.getGuestData as Mock).mockResolvedValue(
        refreshedResponse,
      );

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it("should refresh standard user session successfully", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "Admin User",
        user: "admin",
        email: "admin@example.com",
        roles: ["admin"],
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("Admin User").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        refreshedResponse,
      );

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("keeps a refreshed token in the cookie, never in the body, even for a page of another site (EV-117)", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        aud: "allowed-origin.com",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "Admin User",
        user: "admin",
        email: "admin@example.com",
        roles: ["admin"],
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("Admin User").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        refreshedResponse,
      );
      vi.mocked(createJwt).mockResolvedValue("new-refreshed-jwt-token");

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Origin", "http://allowed-origin.com")
        .set("Cookie", ["redirectTo=http://allowed-origin.com/dashboard"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as { data: Record<string, unknown> };
      expect(body.data).not.toHaveProperty("authToken");
      expect(JSON.stringify(response.body)).not.toContain(
        "new-refreshed-jwt-token",
      );
      const cookies = response.headers["set-cookie"] as unknown as string[];
      expect(cookies.find((c) => c.startsWith("authToken="))).toContain(
        "new-refreshed-jwt-token",
      );

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    describe("audience of the token being refreshed", () => {
      it("reads the host of either audience, never the platform", () => {
        expect(
          audienceHostOf(["variamos-platform", "allowed-origin.com"]),
        ).toBe("allowed-origin.com");
        expect(audienceHostOf("allowed-origin.com")).toBe("allowed-origin.com");
        expect(audienceHostOf("variamos-platform")).toBeUndefined();
        expect(audienceHostOf(undefined)).toBeUndefined();
      });

      const refreshAs = async (aud: string | string[]) => {
        const originalOrigins = EnvVars.CORS.AllowedOrigins;
        Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
          value: ["http://allowed-origin.com", "https://allowed-origin.com"],
          configurable: true,
        });
        try {
          vi.mocked(getToken).mockReturnValue("expired-token");
          vi.mocked(validateToken).mockResolvedValue(
            new SecurityResponseModel<SessionInfo>({
              transactionId: "getSessionInfo",
            }).withResponse({
              sub: "user-123",
              iss: "variamos_ms_admin",
              aud,
              exp: 1000,
              iat: Math.floor(Date.now() / 1000),
              roles: ["admin"],
            } as unknown as SessionInfo),
          );
          vi.mocked(isSessionExpired).mockReturnValue(true);
          (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
            new ResponseModel("getSessionInfo").withResponse(
              User.builder().setId("user-123").setName("Admin User").build(),
            ),
          );
          vi.mocked(createJwt).mockClear();
          vi.mocked(createJwt).mockResolvedValue("new-refreshed-jwt-token");

          return await supertest(app)
            .get("/auth/session-info")
            .set("Origin", "http://allowed-origin.com")
            .set("Cookie", ["redirectTo=http://allowed-origin.com/dashboard"]);
        } finally {
          Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
            value: originalOrigins,
            configurable: true,
          });
        }
      };

      // createJwt sets the issuer and ["variamos-platform", host] again
      it("refreshes a token of the platform for its host", async () => {
        const response = await refreshAs([
          "variamos-platform",
          "allowed-origin.com",
        ]);

        expect(response.status).toBe(HttpStatusCodes.OK);
        expect(response.body.data).not.toHaveProperty("authToken");
        expect(vi.mocked(createJwt).mock.calls[0]?.[1]).toBe(
          "allowed-origin.com",
        );
      });

      it("keeps the host of a token issued before", async () => {
        await refreshAs("allowed-origin.com");

        expect(vi.mocked(createJwt).mock.calls[0]?.[1]).toBe(
          "allowed-origin.com",
        );
      });

      it("gives the page to go back to without any token in its address", async () => {
        const response = await refreshAs("allowed-origin.com");

        const body = response.body as { data: { redirect: string } };
        expect(body.data.redirect).toBe("http://allowed-origin.com/dashboard");
      });
    });
  });

  describe("POST /auth/sign-in", () => {
    it("should return 200 and set cookie on successful sign in", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel("signIn").withResponse(
        mockUser,
      );

      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as { data: { redirect: string } };
      expect(body.data.redirect).toBe("http://localhost:3000");

      const cookies = parseCookies(response);
      // Default SameSite must be Strict, and Max-Age/Expires must be present (maxAge = true)
      expect(cookies.some((c) => c.includes("SameSite=Strict"))).toBe(true);
      expect(
        cookies.some((c) => c.includes("Max-Age=") || c.includes("Expires=")),
      ).toBe(true);
      expect(cookies.some((c) => c.includes("Domain=localhost"))).toBe(true);
      expect(cookies.some((c) => c.includes("HttpOnly"))).toBe(true);
    });

    it("should return error status code when sign-in fails", async () => {
      const expectedResponse = new ResponseModel("signIn").withError(
        DomainErrorCodes.UNAUTHORIZED_ACCESS,
        "Invalid credentials",
      );
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "WrongPassword" });

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it("records a successful sign-in in the access journal", async () => {
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        new ResponseModel("signIn").withResponse(
          User.builder().setId("user-123").setName("John Doe").build(),
        ),
      );

      await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in",
            outcome: "success",
            reason: null,
            userId: "user-123",
            path: "/auth/sign-in",
            statusCode: 200,
          }),
        ),
      );
    });

    it.each([
      [null, null, "invalid_credentials"],
      [{ id: "user-7", active: true }, "user-7", "invalid_credentials"],
      [{ id: "user-8", active: false }, "user-8", "account_inactive"],
    ])(
      "records a failed sign-in with the account it names (%o)",
      async (account, userId, reason) => {
        accessJournal.accountByEmail.mockResolvedValueOnce(account);
        (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
          new ResponseModel("signIn").withError(
            DomainErrorCodes.INVALID_INPUT,
            "Incorrect username or password.",
          ),
        );

        await supertest(app)
          .post("/auth/sign-in")
          .send({ email: "john@example.com", password: "WrongPassword" });

        await vi.waitFor(() =>
          expect(accessJournal.record).toHaveBeenCalledWith(
            expect.objectContaining({
              event: "sign-in",
              outcome: "failed",
              reason,
              userId,
              statusCode: 400,
            }),
          ),
        );
        // Never the typed e-mail: a password is sometimes typed there
        expect(JSON.stringify(accessJournal.record.mock.calls)).not.toContain(
          "john@example.com",
        );
      },
    );

    it("records a sign-in that failed on the server as such, not as a wrong password", async () => {
      accessJournal.accountByEmail.mockResolvedValueOnce({
        id: "user-7",
        active: true,
      });
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        new ResponseModel("signIn").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "An unexpected error occurred.",
        ),
      );

      await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Right-pass-1" });

      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in",
            outcome: "failed",
            reason: "system_error",
          }),
        ),
      );
    });

    it("should redirect to external allowed redirect origin on successful sign in", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel("signIn").withResponse(
        mockUser,
      );

      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .set("Cookie", ["redirectTo=http://allowed-origin.com/dashboard"])
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as { data: { redirect: string } };
      expect(body.data.redirect).toBe("http://allowed-origin.com/dashboard");

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should return 400 if email is missing", async () => {
      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 if password is missing", async () => {
      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 400 if body is completely empty", async () => {
      const response = await supertest(app)
        .post("/auth/sign-in")
        .set("Content-Type", "text/plain") // Bypass json parser
        .send("hello");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when sign-in throws an exception", async () => {
      (UserAuthUseCase.prototype.signIn as Mock).mockRejectedValue(
        new Error("Unexpected sign-in error"),
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });

  describe("POST /auth/sign-up", () => {
    it("should return 200 on successful sign up", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel("signUp").withResponse(
        mockUser,
      );

      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.message).toBe("You have successfully signed up!");
    });

    it("should return 200 with signup successful message even on conflict (already exists)", async () => {
      // The use case answers a taken address as a free one (EV-98)
      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        new ResponseModel("signUp"),
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "already@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body).toEqual({
        transactionId: "signUp",
        message: "You have successfully signed up!",
      });
    });

    it("should return 400 when password and passwordConfirmation do not match", async () => {
      const expectedResponse = new ResponseModel("signUp").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Passwords do not match",
      );
      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Mismatch123!",
      });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return internal status code on validation failure", async () => {
      const expectedResponse = new ResponseModel("signUp").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid name",
      );
      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when sign-up throws an exception", async () => {
      (UserAuthUseCase.prototype.signUp as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /auth/logout", () => {
    it("should clear authToken cookie and return 200", async () => {
      const response = await supertest(app).post("/auth/logout");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      expect(cookies.some((c) => c.includes("authToken=;"))).toBe(true);
    });
  });

  describe("POST /auth/guest/sign-in", () => {
    it("should return 200 and set cookie on guest sign in", async () => {
      const mockUser = User.builder().setId(GUEST_ID).setName("Guest").build();
      const expectedResponse = new ResponseModel("signInAsGuest").withResponse({
        user: mockUser,
        guestSecret: GUEST_SECRET,
      });

      vi.mocked(createJwt).mockResolvedValue("guest-jwt-token");
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeDefined();
      // The browser keeps the secret to come back as this guest (SEC-14)
      expect(response.body.data).toMatchObject({
        id: GUEST_ID,
        guestSecret: GUEST_SECRET,
      });
    });

    describe("what the browser shows (AUTH-11, SEC-14)", () => {
      beforeEach(() => {
        vi.mocked(createJwt).mockResolvedValue("guest-jwt-token");
        (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
          new ResponseModel("signInAsGuest").withResponse({
            user: User.builder().setId(GUEST_ID).setName("Guest").build(),
            guestSecret: GUEST_SECRET,
          }),
        );
      });

      it.each([
        [
          "a null identifier, as a browser without a kept guest",
          { guestId: null },
        ],
        ["an empty identifier", { guestId: "" }],
        ["no identifier", {}],
      ])("asks a new guest for %s", async (_, body) => {
        const response = await supertest(app)
          .post("/auth/guest/sign-in")
          .send(body);

        expect(response.status).toBe(HttpStatusCodes.OK);
        expect(UserAuthUseCase.prototype.signInAsGuest).toHaveBeenCalledWith(
          expect.objectContaining({
            data: { guestId: null, guestSecret: null },
          }),
        );
      });

      it("reads the identifier in lowercase, with its secret", async () => {
        await supertest(app)
          .post("/auth/guest/sign-in")
          .send({ guestId: GUEST_ID.toUpperCase(), guestSecret: GUEST_SECRET });

        expect(UserAuthUseCase.prototype.signInAsGuest).toHaveBeenCalledWith(
          expect.objectContaining({
            data: { guestId: GUEST_ID, guestSecret: GUEST_SECRET },
          }),
        );
      });

      it.each([
        ["an identifier that is not a UUID", { guestId: "abc" }],
        ["a number", { guestId: 123 }],
        [
          "a secret too long",
          { guestId: GUEST_ID, guestSecret: "s".repeat(129) },
        ],
        ["a secret that is not text", { guestId: GUEST_ID, guestSecret: 42 }],
      ])("refuses %s with 400", async (_, body) => {
        const response = await supertest(app)
          .post("/auth/guest/sign-in")
          .send(body);

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(UserAuthUseCase.prototype.signInAsGuest).not.toHaveBeenCalled();
      });
    });

    it("should return error code when guest data retrieval fails", async () => {
      const expectedResponse = new ResponseModel("signInAsGuest").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid guest id",
      );
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when guest sign-in throws an exception", async () => {
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });

    it("should handle external allowed redirect origin on guest sign in", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockUser = User.builder().setId(GUEST_ID).setName("Guest").build();
      const expectedResponse = new ResponseModel("signInAsGuest").withResponse({
        user: mockUser,
        guestSecret: GUEST_SECRET,
      });

      vi.mocked(createJwt).mockResolvedValue("guest-jwt-token");
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .set("Cookie", ["redirectTo=http://allowed-origin.com/dashboard"])
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as { data: { redirect: string } };
      expect(body.data.redirect).toBe("http://allowed-origin.com/dashboard");

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });
  });

  // Temporary sign-in of a local interface on production (2026-11-17)
  describe("local interfaces of AUTH_LOCAL_DEV_ORIGINS", () => {
    const LOCAL = "http://localhost:3000";

    const allowLocalDev = (until: string) => {
      vi.stubEnv("AUTH_LOCAL_DEV_ORIGINS", `${LOCAL},http://127.0.0.1:3000`);
      vi.stubEnv("AUTH_LOCAL_DEV_UNTIL", until);
    };

    const validSession = (exp: number) => {
      const payload = {
        sub: "user-123",
        exp,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      vi.mocked(getToken).mockReturnValue("current-token");
      vi.mocked(validateToken).mockResolvedValue(
        new SecurityResponseModel<SessionInfo>({
          transactionId: "getSessionInfo",
        }).withResponse(payload),
      );
      vi.mocked(sessionInfoToSessionUser).mockReturnValue({
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      });
    };

    const refreshedSession = () => {
      validSession(1000);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        new ResponseModel("getSessionInfo").withResponse(
          User.builder().setId("user-123").setName("John Doe").build(),
        ),
      );
      vi.mocked(createJwt).mockResolvedValue("refreshed-token");
    };

    it("gives the current token in the address back to a listed local page", async () => {
      allowLocalDev("2999-12-31");
      validSession(9999999999);
      vi.mocked(isSessionExpired).mockReturnValue(false);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", [`redirectTo=${LOCAL}/dashboard`]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as {
        data: { redirect?: string; authToken?: string };
      };
      expect(body.data.redirect).toBe(
        `${LOCAL}/dashboard?authToken=current-token`,
      );
      expect(body.data.authToken).toBeUndefined();
    });

    it("gives a refreshed token in the body and the address to a listed local page", async () => {
      allowLocalDev("2999-12-31");
      refreshedSession();

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Origin", LOCAL)
        .set("Cookie", [`redirectTo=${LOCAL}/dashboard`]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as {
        data: { redirect?: string; authToken?: string };
      };
      expect(body.data.authToken).toBe("refreshed-token");
      expect(body.data.redirect).toBe(
        `${LOCAL}/dashboard?authToken=refreshed-token`,
      );
    });

    it("gives the token to a guest sent back to a listed local page", async () => {
      allowLocalDev("2999-12-31");
      vi.mocked(createJwt).mockResolvedValue("guest-jwt-token");
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        new ResponseModel("signInAsGuest").withResponse({
          user: User.builder().setId(GUEST_ID).setName("Guest").build(),
          guestSecret: GUEST_SECRET,
        }),
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .set("Cookie", ["redirectTo=http://127.0.0.1:3000/"])
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as { data: { redirect: string } };
      expect(body.data.redirect).toBe(
        "http://127.0.0.1:3000/?authToken=guest-jwt-token",
      );
    });

    it("gives nothing to a local page that is not listed", async () => {
      allowLocalDev("2999-12-31");
      refreshedSession();

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Origin", "http://localhost:4000")
        .set("Cookie", ["redirectTo=http://localhost:4000/dashboard"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(JSON.stringify(response.body)).not.toContain("refreshed-token");
    });

    it("stops once the end date is past, without a restart", async () => {
      allowLocalDev("2026-01-31");
      refreshedSession();

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Origin", LOCAL)
        .set("Cookie", [`redirectTo=${LOCAL}/dashboard`]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(JSON.stringify(response.body)).not.toContain("refreshed-token");
      const body = response.body as { data: { redirect?: string } };
      expect(body.data.redirect).toBeUndefined();
    });
  });

  describe("GET /auth/my-account", () => {
    it("should return 200 on successful fetch", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel("myAccount").withResponse(
        mockUser,
      );
      (UserQueryUseCase.prototype.myAccount as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).get("/auth/my-account");

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 500 when getMyAccount throws an exception", async () => {
      (UserQueryUseCase.prototype.myAccount as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/auth/my-account");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("PUT /auth/my-account/information", () => {
    it("should return 200 on successful update", async () => {
      const expectedResponse = new ResponseModel(
        "updateMyAccountInformation",
      ).withResponse(null);
      (UserManagementUseCase.prototype.updateProfile as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .put("/auth/my-account/information")
        .send({ countryCode: "FR" });

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 500 when updatePersonalInformation throws an exception", async () => {
      (UserManagementUseCase.prototype.updateProfile as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .put("/auth/my-account/information")
        .send({ countryCode: "FR" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("PUT /auth/password-update", () => {
    it("should return 200 on successful password update", async () => {
      const expectedResponse = new ResponseModel("passwordUpdate").withResponse(
        null,
      );

      (
        UserManagementUseCase.prototype.updatePassword as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put("/auth/password-update").send({
        currentPassword: "OldPassword123!",
        newPassword: "NewPassword123!",
        passwordConfirmation: "NewPassword123!",
      });

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 400 if validation or password parameters are invalid", async () => {
      const expectedResponse = new ResponseModel("passwordUpdate").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid password",
      );
      (
        UserManagementUseCase.prototype.updatePassword as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put("/auth/password-update").send({
        currentPassword: "OldPassword123!",
        newPassword: "NewPassword123!",
        passwordConfirmation: "Mismatch",
      });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("counts a wrong current password toward the limit, not a refused new one (AUTH-09)", async () => {
      const send = () =>
        supertest(app).put("/auth/password-update").send({
          currentPassword: "OldPassword123!",
          newPassword: "NewPassword123!",
          passwordConfirmation: "NewPassword123!",
        });
      const remaining = (response: supertest.Response) =>
        /r=(\d+)/.exec(String(response.headers.ratelimit))?.[1];
      const answer = (message: string) =>
        (
          UserManagementUseCase.prototype.updatePassword as Mock
        ).mockResolvedValue(
          new ResponseModel("passwordUpdate").withError(
            DomainErrorCodes.INVALID_INPUT,
            message,
          ),
        );

      answer("Current password is incorrect.");
      const first = await send();
      answer("Password must be between 8 and 64 characters long.");
      const second = await send();
      const third = await send();

      expect(first.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(remaining(first)).toMatch(/^\d+$/);
      // The wrong password stays counted; the refused new one is given back
      expect(Number(remaining(third))).toBe(Number(remaining(second)));
      expect(Number(remaining(second))).toBe(Number(remaining(first)) - 1);
    });

    it("should return 500 when updatePassword throws an exception", async () => {
      (
        UserManagementUseCase.prototype.updatePassword as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).put("/auth/password-update").send({
        currentPassword: "OldPassword123!",
        newPassword: "NewPassword123!",
        passwordConfirmation: "NewPassword123!",
      });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /auth/google/callback", () => {
    it("should verify ID token, create session user, and return 302 redirect", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setEmail("john@example.com")
        .setCountryCode("CO")
        .build();
      const expectedResponse = new ResponseModel(
        "loginWithGoogle",
      ).withResponse(mockUser);
      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe("http://localhost:3000");
    });

    it("sends an account without a country through the login page, then home (EV-90)", async () => {
      const withoutCountry = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setEmail("john@example.com")
        .build();
      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withResponse(withoutCountry),
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      // Signed in already: the session cookie is set before the detour
      expect(
        parseCookies(response).some((c) =>
          c.startsWith("authToken=google-jwt-token"),
        ),
      ).toBe(true);
      // No page to go to in the address: the login page goes to its home
      expect(response.headers.location).toBe(
        `${web.loginRedirectUri}?signed-in=google`,
      );
    });

    it("should redirect to login with error query param if findOrCreateUser fails", async () => {
      const expectedResponse = new ResponseModel("loginWithGoogle").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Creation failed",
      );
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain("reason=sign-in-failed");
      expect(response.headers.location).not.toContain("Creation");
    });

    it("redirects an inactive account with its own reason", async () => {
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withError(
          DomainErrorCodes.FORBIDDEN,
          "Your account is disabled.",
        ),
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain("reason=account-inactive");
      expect(response.headers.location).not.toContain("errorMessage");
    });

    it("records a Google sign-in, refused or accepted", async () => {
      accessJournal.accountByEmail.mockResolvedValueOnce({
        id: "user-8",
        active: false,
      });
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withError(
          DomainErrorCodes.FORBIDDEN,
          "Your account is disabled.",
        ),
      );

      await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in.google",
            outcome: "failed",
            reason: "account_inactive",
            userId: "user-8",
            statusCode: 302,
          }),
        ),
      );

      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withResponse(
          User.builder().setId("user-123").setEmail("john@example.com").build(),
        ),
      );

      await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in.google",
            outcome: "success",
            userId: "user-123",
          }),
        ),
      );
    });

    it("hands the use case the Google account, its identifier and whether its address is verified", async () => {
      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withResponse(
          User.builder().setId("user-123").setEmail("john@example.com").build(),
        ),
      );

      await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "unverified-token", g_csrf_token: GOOGLE_CSRF });

      expect(UserAuthUseCase.prototype.signInWithGoogle).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            sub: "google-sub-john",
            email: "john@example.com",
            name: "John Doe",
            emailVerified: false,
            hostedDomain: undefined,
          },
        }),
      );
    });

    it("records why Google may not open an account", async () => {
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          "google_password_account",
        ),
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.headers.location).toContain("reason=sign-in-failed");
      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in.google",
            outcome: "failed",
            reason: "google_password_account",
          }),
        ),
      );
    });

    it("refuses a missing or different g_csrf_token before reading the credential", async () => {
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockClear();

      const missing = await supertest(app)
        .post("/auth/google/callback")
        .send({ credential: "mock-google-id-token" });
      const onlyInBody = await supertest(app)
        .post("/auth/google/callback")
        .send({ credential: "mock-google-id-token", g_csrf_token: "x" });
      const different = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", ["g_csrf_token=from-cookie"])
        .send({ credential: "mock-google-id-token", g_csrf_token: "other" });

      for (const response of [missing, onlyInBody, different]) {
        expect(response.status).toBe(302);
        expect(response.headers.location).toContain("reason=sign-in-failed");
        expect(String(response.headers["set-cookie"] ?? "")).not.toContain(
          "authToken",
        );
      }
      expect(UserAuthUseCase.prototype.signInWithGoogle).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in.google",
            outcome: "failed",
            reason: "google_csrf_mismatch",
          }),
        ),
      );
    });

    it("records a Google sign-in once, even when the session fails after it", async () => {
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        new ResponseModel("loginWithGoogle").withResponse(
          User.builder().setId("user-123").setEmail("john@example.com").build(),
        ),
      );
      vi.mocked(createJwt).mockRejectedValue(new Error("signing failed"));

      await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({ event: "sign-in.google" }),
        ),
      );
      expect(accessJournal.record).toHaveBeenCalledOnce();
    });

    it("records a Google sign-in that fails on the token", async () => {
      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "invalid-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      await vi.waitFor(() =>
        expect(accessJournal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "sign-in.google",
            outcome: "failed",
          }),
        ),
      );
      expect(accessJournal.record).toHaveBeenCalledTimes(1);
    });

    it("should redirect to login if ticket verification throws an exception", async () => {
      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "invalid-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain("reason=sign-in-failed");
    });

    it("should redirect to login if ticket verification succeeds but payload is empty", async () => {
      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "empty-payload-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain("reason=sign-in-failed");
    });

    it("should handle external allowed redirect origin and append token to redirect location", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setEmail("john@example.com")
        .setCountryCode("CO")
        .build();
      const expectedResponse = new ResponseModel(
        "loginWithGoogle",
      ).withResponse(mockUser);
      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [
          "redirectTo=http://allowed-origin.com/dashboard",
          googleCsrfCookie,
        ])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe("http://localhost:3000");

      const cookies = parseCookies(response);
      // Ensure redirectTo is NOT cleared since remove=false
      expect(cookies.some((c) => c.includes("redirectTo=;"))).toBe(false);

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });
  });

  describe("POST /auth/forgot-password", () => {
    it("should return 200 and forgotPasswordResponse on success", async () => {
      const expectedResponse = new ResponseModel("forgotPassword", {
        message: "Password reset email sent",
      }).withResponse(null);
      (UserPasswordUseCase.prototype.requestReset as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "test@example.com" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(mapDomainErrorToHttpStatus).not.toHaveBeenCalled();
    });

    it("should return error status code when requestPasswordReset fails", async () => {
      const expectedResponse = new ResponseModel("forgotPassword").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Email not found",
      );
      (UserPasswordUseCase.prototype.requestReset as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "notfound@example.com" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when forgot-password throws an exception", async () => {
      (UserPasswordUseCase.prototype.requestReset as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "test@example.com" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /auth/verify-token, answers", () => {
    it("should return 200 and verifyResponse on success", async () => {
      const expectedResponse = new ResponseModel("verifyToken", {
        message: "Token verified",
      }).withResponse(null);
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: "valid-token" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(mapDomainErrorToHttpStatus).not.toHaveBeenCalled();
    });

    it("should return error status code when token verification fails", async () => {
      const expectedResponse = new ResponseModel("verifyToken").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Token expired",
      );
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: "expired-token" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when verify-token throws an exception", async () => {
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: "token" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });

    it("no longer reads a token from the URL", async () => {
      const response = await supertest(app)
        .get("/auth/verify-token")
        .query({ token: "valid-token" });

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
      expect(UserPasswordUseCase.prototype.verifyToken).not.toHaveBeenCalled();
    });
  });

  describe("GET /auth/password-policy", () => {
    it("returns the policy without a session", async () => {
      (
        UserPasswordUseCase.prototype.getPasswordPolicy as Mock
      ).mockResolvedValue(
        new ResponseModel("getPasswordPolicy").withResponse({ minLength: 12 }),
      );

      const response = await supertest(app).get("/auth/password-policy");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual({ minLength: 12 });
    });

    it("answers 500 when the policy cannot be read", async () => {
      (
        UserPasswordUseCase.prototype.getPasswordPolicy as Mock
      ).mockRejectedValue(new Error("db down"));

      const response = await supertest(app).get("/auth/password-policy");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /auth/verify-token", () => {
    it("reads the token from the body, not from the URL", async () => {
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockResolvedValue(
        new ResponseModel("verifyToken"),
      );

      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: "valid-token" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserPasswordUseCase.prototype.verifyToken).toHaveBeenCalledWith(
        expect.objectContaining({ data: "valid-token" }),
      );
    });

    it("refuses a token that is not text, before the use case", async () => {
      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: { $ne: "" } });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(UserPasswordUseCase.prototype.verifyToken).not.toHaveBeenCalled();
    });
  });

  describe("POST /auth/reset-password", () => {
    it("should return 200 and resetResponse on success", async () => {
      const expectedResponse = new ResponseModel("resetPassword", {
        message: "Password updated successfully",
      }).withResponse(null);
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "valid-token", password: "NewPassword123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(mapDomainErrorToHttpStatus).not.toHaveBeenCalled();
    });

    it("should return error status code when resetPassword fails", async () => {
      const expectedResponse = new ResponseModel("resetPassword").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid token",
      );
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "invalid-token", password: "NewPassword123!" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("answers 400 with PASSWORD_REUSED for the current password", async () => {
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockResolvedValue(
        new ResponseModel("resetPassword").withError(
          DomainErrorCodes.PASSWORD_REUSED,
          "New password cannot be the same as the old password.",
        ),
      );

      const response = await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "valid-token", password: "OldPassword123!" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.errorCode).toBe(DomainErrorCodes.PASSWORD_REUSED);
    });

    it("should return 500 when resetPassword throws an exception", async () => {
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "token", password: "NewPassword123!" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /auth/redirects", () => {
    it("should return 200 and set redirect cookie if valid allowed origin", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "http://allowed-origin.com/dashboard" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeDefined();

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should return 200 but ignore cookie set if disallowed origin", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: [REDIRECT_CALLER],
        configurable: true,
      });

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "http://disallowed-origin.com/dashboard" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeUndefined();

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should return 200 directly if no url parameter is provided", async () => {
      allowOrigins([REDIRECT_CALLER]);
      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({});

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeUndefined();
    });

    it("should handle invalid url gracefully and return 200 without cookie set", async () => {
      allowOrigins([REDIRECT_CALLER]);
      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "not-a-valid-url" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeUndefined();
    });

    it.each([
      "javascript:alert(document.cookie)",
      "data:text/html,hello",
      "file:///etc/passwd",
    ])("does not keep %s, whose origin reads null", async (url) => {
      allowOrigins([REDIRECT_CALLER]);
      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["set-cookie"]).toBeUndefined();
    });

    it("does not keep a non-web address even when the list names the origin null", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["null", REDIRECT_CALLER],
        configurable: true,
      });

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "javascript:alert(1)" });

      expect(response.headers["set-cookie"]).toBeUndefined();

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });
  });

  describe("POST /auth/redirects from another site (FRS-22)", () => {
    it.each([
      ["no origin", undefined],
      ["the origin null", "null"],
      ["an origin not allowed", "https://evil.example"],
    ])("refuses a request with %s, without cookie", async (_, origin) => {
      allowOrigins([REDIRECT_CALLER]);
      const call = supertest(app).post("/auth/redirects");
      if (origin) call.set("Origin", origin);

      const response = await call.send({
        url: `${REDIRECT_CALLER}/dashboard`,
      });

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
      expect(response.body).toMatchObject({
        errorCode: DomainErrorCodes.FORBIDDEN,
      });
      expect(response.headers["set-cookie"]).toBeUndefined();
    });
  });

  describe("POST /auth/google/callback without a client identifier (AUTH-17)", () => {
    it("sends back to the login page before reading the credential", async () => {
      const original = web.googleClientId;
      web.googleClientId = undefined;
      onTestFinished(() => {
        web.googleClientId = original;
      });

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "valid-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(
        `${web.loginRedirectUri}?reason=sign-in-failed`,
      );
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(accessJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sign-in.google",
          outcome: "failed",
          reason: "google_not_configured",
        }),
      );
    });
  });

  describe("Stryker Mutant Killers", () => {
    let originalHomeRedirectUri: string | undefined;

    beforeAll(() => {
      originalHomeRedirectUri = web.homeRedirectUri;
    });

    afterAll(() => {
      web.homeRedirectUri = originalHomeRedirectUri;
    });

    it("should handle fallback HOME_URL when web.homeRedirectUri is empty (Line 42)", async () => {
      // The page to go back to is on the local interface
      allowOrigins(["http://localhost:3000"]);
      web.homeRedirectUri = "";

      const mockUserAuthUseCase = mock<UserAuthUseCase>();
      const mockUserPasswordUseCase = mock<UserPasswordUseCase>();
      const mockUserManagementUseCase = mock<UserManagementUseCase>();
      const mockUserQueryUseCase = mock<UserQueryUseCase>();

      const testApp = express();
      testApp.use(express.json());
      testApp.use(cookieParser("secret"));
      testApp.use(
        "/auth-fallback",
        createAuthRouter({
          userAuthUseCase: mockUserAuthUseCase,
          userPasswordUseCase: mockUserPasswordUseCase,
          userManagementUseCase: mockUserManagementUseCase,
          userQueryUseCase: mockUserQueryUseCase,
          mfaSignIn: noMfaSignIn,
          accessJournal,
          web,
        }),
      );

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel<User>("signIn").withResponse(
        mockUser,
      );
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      mockUserAuthUseCase.signIn.mockResolvedValue(expectedResponse);

      const response = await supertest(testApp)
        .post("/auth-fallback/sign-in")
        .set("Cookie", ["redirectTo=http://localhost:3000/dashboard"])
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.redirect).toBe(
        "http://localhost:3000/dashboard",
      );
    });

    it("should not clear cookie and not return set-cookie for redirectTo if redirectTo cookie is absent (Line 63)", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      expect(cookies.some((c) => c.includes("redirectTo="))).toBe(false);
    });

    it("should call logger.err with invalid URL and error when getUrl throws (Lines 83, 84, 85)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "John Doe",
        user: "john",
        email: "john@example.com",
      };

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(false);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=http://[invalid-url]"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "getSessionInfo Invalid URL: http://[invalid-url]",
        ),
      );
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should return secure false cookie when sameSite is not none (Line 109)", async () => {
      const originalSecure = web.cookie.secure;
      web.cookie.secure = false;

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel<User>("signIn").withResponse(
        mockUser,
      );
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      const authCookie = cookies.find((c) => c.includes("authToken="));
      expect(authCookie).toBeDefined();
      expect(authCookie?.includes("Secure")).toBe(false);

      web.cookie.secure = originalSecure;
    });

    it("should return early when validationResponse has errorCode (Line 130)", async () => {
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withError(HttpStatusCodes.UNAUTHORIZED, "Invalid Token");
      vi.mocked(getToken).mockReturnValue("bad-token");
      vi.mocked(validateToken).mockResolvedValue(validationResponse);

      vi.mocked(isSessionExpired).mockClear();

      const response = await supertest(app).get("/auth/session-info");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(isSessionExpired).not.toHaveBeenCalled();
    });

    it("should handle refresh boundary at exactly refreshLimit (Line 160)", async () => {
      const mockToken = "valid-token";
      const maxAge = web.cookie.maxAge;
      const now = Date.now();
      const userIat = Math.floor((now - maxAge) / 1000);
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: userIat,
      } as SessionInfo;

      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);

      const dateSpy = vi
        .spyOn(Date, "now")
        .mockReturnValue(userIat * 1000 + maxAge + 1);

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
      dateSpy.mockRestore();
    });

    it("should handle missing roles gracefully by defaulting to empty array (Line 171)", async () => {
      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      const mockDomainUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setUser("john")
        .setEmail("john@example.com")
        .setRoles([])
        .setPermissions([])
        .build();

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        new ResponseModel<User>("getSessionInfo").withResponse(mockDomainUser),
      );
      vi.mocked(createJwt).mockResolvedValue("new-jwt-token");

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserQueryUseCase.prototype.sessionUser).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "getSessionInfo",
          data: "user-123",
        }),
      );
      expect(createJwt).toHaveBeenCalledWith(
        expect.objectContaining({ roles: [] }),
        undefined,
        { authTime: undefined },
      );
    });

    it("should return undefined authToken when mixed local/external aud and origin are provided (Line 218)", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const mockToken = "valid-token";

      // Case A: aud is external, origin is local (no Origin header provided)
      const mockUserPayloadA = {
        sub: "user-123",
        aud: "allowed-origin.com",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      const validationResponseA = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayloadA);
      const sessionUser = {
        id: "user-123",
        name: "Admin User",
        user: "admin",
        email: "admin@example.com",
        roles: ["admin"],
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("Admin User").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponseA);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        refreshedResponse,
      );
      vi.mocked(createJwt).mockResolvedValue("new-refreshed-jwt-token");

      const responseA = await supertest(app).get("/auth/session-info");
      expect(responseA.status).toBe(HttpStatusCodes.OK);
      expect(responseA.body.data.authToken).toBeUndefined();

      // Case B: aud is local, origin is external
      const mockUserPayloadB = {
        sub: "user-123",
        aud: "localhost",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      const validationResponseB = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayloadB);

      vi.mocked(validateToken).mockResolvedValue(validationResponseB);

      const responseB = await supertest(app)
        .get("/auth/session-info")
        .set("Origin", "http://allowed-origin.com");

      expect(responseB.status).toBe(HttpStatusCodes.OK);
      expect(responseB.body.data.authToken).toBeUndefined();

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should call logger.err with error and true flag when signIn throws (Line 290)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      (UserAuthUseCase.prototype.signIn as Mock).mockRejectedValue(
        new Error("Unexpected sign-in error"),
      );

      const response = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      expect(JSON.stringify(loggerSpy.mock.calls)).not.toContain(
        "Password123!",
      );
      loggerSpy.mockRestore();
    });

    it("should verify transactionId is returned in signIn and signUp responses (Line 235 & 303)", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedSignInResponse = new ResponseModel("signIn").withResponse(
        mockUser,
      );
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      (UserAuthUseCase.prototype.signIn as Mock).mockResolvedValue(
        expectedSignInResponse,
      );

      const signInResponse = await supertest(app)
        .post("/auth/sign-in")
        .send({ email: "john@example.com", password: "Password123!" });

      expect(signInResponse.status).toBe(HttpStatusCodes.OK);
      expect(signInResponse.body.transactionId).toBe("signIn");

      const expectedSignUpResponse = new ResponseModel("signUp").withResponse(
        mockUser,
      );
      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        expectedSignUpResponse,
      );

      const signUpResponse = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(signUpResponse.status).toBe(HttpStatusCodes.OK);
      expect(signUpResponse.body.transactionId).toBe("signUp");
    });

    it("should handle errorCode in signUp response mapping and return mapped error (Line 336)", async () => {
      const expectedResponse = new ResponseModel("signUp").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "System failure",
      );
      (UserAuthUseCase.prototype.signUp as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });

    it("should call logger.err with true flag when signUp throws (Line 344)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserAuthUseCase.prototype.signUp as Mock).mockRejectedValue(
        new Error("Database offline"),
      );

      const response = await supertest(app).post("/auth/sign-up").send({
        name: "John Doe",
        email: "john@example.com",
        password: "Password123!",
        passwordConfirmation: "Password123!",
      });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should set cookie maxAge false when logout is called (Lines 357 & 358)", async () => {
      const response = await supertest(app).post("/auth/logout");
      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      const authCookie = cookies.find((c) => c.includes("authToken="));
      expect(authCookie).toBeDefined();
      expect(
        authCookie?.includes("Max-Age=0") ||
          authCookie?.includes("Expires=Thu, 01 Jan 1970"),
      ).toBe(true);
    });

    it("should call logger.err in validateGoogleCode when verification throws (Line 390)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "invalid-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      // The error as text, never the object (AUTH-18)
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error when validating"),
      );
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in findOrCreate call during google callback (Line 397)", async () => {
      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .setEmail("john@example.com")
        .build();
      const expectedResponse = new ResponseModel(
        "loginWithGoogle",
      ).withResponse(mockUser);
      vi.mocked(createJwt).mockResolvedValue("google-jwt-token");
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(UserAuthUseCase.prototype.signInWithGoogle).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "loginWithGoogle" }),
      );
    });

    it("should redirect to login with errorMessage when findOrCreate returns null data (Line 415)", async () => {
      const expectedResponse = new ResponseModel(
        "loginWithGoogle",
      ).withResponse(null);
      (UserAuthUseCase.prototype.signInWithGoogle as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({
          credential: "mock-google-id-token",
          g_csrf_token: GOOGLE_CSRF,
        });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain("reason=sign-in-failed");
    });

    it("should call logger.err with true flag when google callback throws (Line 440)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const response = await supertest(app)
        .post("/auth/google/callback")
        .set("Cookie", [googleCsrfCookie])
        .send({ credential: "invalid-token", g_csrf_token: GOOGLE_CSRF });

      expect(response.status).toBe(302);
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in myAccount call (Line 446)", async () => {
      const expectedResponse = new ResponseModel("myAccount").withResponse(
        null,
      );
      (UserQueryUseCase.prototype.myAccount as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app).get("/auth/my-account");
      expect(UserQueryUseCase.prototype.myAccount).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "myAccount" }),
      );
    });

    it("should call logger.err with true flag when my-account throws (Line 456)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserQueryUseCase.prototype.myAccount as Mock).mockRejectedValue(
        new Error("MyAccount failed"),
      );

      await supertest(app).get("/auth/my-account");
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in updateProfile call (Line 470)", async () => {
      const expectedResponse = new ResponseModel(
        "updateMyAccountInformation",
      ).withResponse(null);
      (UserManagementUseCase.prototype.updateProfile as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app)
        .put("/auth/my-account/information")
        .send({ countryCode: "US" });

      expect(
        UserManagementUseCase.prototype.updateProfile,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "updateMyAccountInformation",
        }),
      );
    });

    it("should call logger.err with true flag when updateProfile throws (Line 490)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserManagementUseCase.prototype.updateProfile as Mock).mockRejectedValue(
        new Error("Update failed"),
      );

      await supertest(app)
        .put("/auth/my-account/information")
        .send({ countryCode: "US" });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in updatePassword call (Line 502)", async () => {
      const expectedResponse = new ResponseModel("passwordUpdate").withResponse(
        null,
      );
      (
        UserManagementUseCase.prototype.updatePassword as Mock
      ).mockResolvedValue(expectedResponse);

      await supertest(app).put("/auth/password-update").send({
        currentPassword: "a",
        newPassword: "b",
        passwordConfirmation: "b",
      });

      expect(
        UserManagementUseCase.prototype.updatePassword,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "passwordUpdate" }),
      );
    });

    it("should call logger.err with true flag when updatePassword throws (Line 523)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (
        UserManagementUseCase.prototype.updatePassword as Mock
      ).mockRejectedValue(new Error("Pass failed"));

      await supertest(app).put("/auth/password-update").send({
        currentPassword: "a",
        newPassword: "b",
        passwordConfirmation: "b",
      });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("passes the transaction to signInAsGuest (Line 534)", async () => {
      const expectedResponse = new ResponseModel("signInAsGuest").withResponse(
        null,
      );
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(UserAuthUseCase.prototype.signInAsGuest).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "signInAsGuest" }),
      );
    });

    it("should fallback to HOME_REDIRECT_URI during guest sign-in when redirect is empty (Line 572)", async () => {
      const mockUser = User.builder().setId(GUEST_ID).setName("Guest").build();
      const expectedResponse = new ResponseModel("signInAsGuest").withResponse({
        user: mockUser,
        guestSecret: GUEST_SECRET,
      });
      vi.mocked(createJwt).mockResolvedValue("guest-token");
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.redirect).toBe(web.homeRedirectUri);
    });

    it("should call logger.err with true flag when guest sign-in throws (Line 577)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserAuthUseCase.prototype.signInAsGuest as Mock).mockRejectedValue(
        new Error("Guest throw"),
      );

      await supertest(app)
        .post("/auth/guest/sign-in")
        .send({ guestId: GUEST_ID });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should not execute catch block when url is not provided to /redirects (Line 593)", async () => {
      allowOrigins([REDIRECT_CALLER]);
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({});

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(loggerSpy).not.toHaveBeenCalled();
      loggerSpy.mockRestore();
    });

    it("should execute catch block and log error when url is invalid in /redirects (Line 603)", async () => {
      allowOrigins([REDIRECT_CALLER]);
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "not-a-valid-url" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(loggerSpy).toHaveBeenCalledWith(
        "POST: /auth/redirects Invalid redirect URL:",
      );
      // The error as text, never the object
      expect(
        loggerSpy.mock.calls.every(([content]) => typeof content === "string"),
      ).toBe(true);
      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should call getCookieOptions with sameSite none in /redirects (Line 610)", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://allowed-origin.com", "https://allowed-origin.com"],
        configurable: true,
      });

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "http://allowed-origin.com/dashboard" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      expect(
        cookies.some(
          (c) => c.includes("redirectTo=") && c.includes("SameSite=None"),
        ),
      ).toBe(true);

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should verify transactionId in forgotPassword call (Line 617)", async () => {
      const expectedResponse = new ResponseModel("forgotPassword").withResponse(
        null,
      );
      (UserPasswordUseCase.prototype.requestReset as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "test@example.com" });

      expect(UserPasswordUseCase.prototype.requestReset).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "forgotPassword" }),
      );
    });

    it("should return early when forgotPasswordResponse has errorCode (Line 625)", async () => {
      const expectedResponse = new ResponseModel("forgotPassword").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Email missing",
      );
      (UserPasswordUseCase.prototype.requestReset as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should call logger.err with true flag when forgot-password throws (Line 633)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserPasswordUseCase.prototype.requestReset as Mock).mockRejectedValue(
        new Error("Forgot error"),
      );

      await supertest(app)
        .post("/auth/forgot-password")
        .send({ email: "test@example.com" });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in verifyToken call and pass the body token", async () => {
      const expectedResponse = new ResponseModel("verifyToken").withResponse(
        null,
      );
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app).post("/auth/verify-token").send({ token: "test" });

      expect(UserPasswordUseCase.prototype.verifyToken).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "verifyToken",
          data: "test",
        }),
      );
    });

    it("should return early when verifyToken response has errorCode (Line 654)", async () => {
      const expectedResponse = new ResponseModel("verifyToken").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Expired",
      );
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/verify-token")
        .send({ token: "expired" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should call logger.err with true flag when verifyToken throws (Line 662)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserPasswordUseCase.prototype.verifyToken as Mock).mockRejectedValue(
        new Error("Verify throw"),
      );

      await supertest(app).post("/auth/verify-token").send({ token: "token" });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should verify transactionId in resetPassword call (Line 675)", async () => {
      const expectedResponse = new ResponseModel("resetPassword").withResponse(
        null,
      );
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockResolvedValue(
        expectedResponse,
      );

      await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "t", password: "p" });

      expect(UserPasswordUseCase.prototype.resetPassword).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "resetPassword" }),
      );
    });

    it("should return early when resetPassword response has errorCode (Line 686)", async () => {
      const expectedResponse = new ResponseModel("resetPassword").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Fail",
      );
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockResolvedValue(
        expectedResponse,
      );

      const response = await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "t", password: "p" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should call logger.err with true flag when resetPassword throws (Line 692)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      (UserPasswordUseCase.prototype.resetPassword as Mock).mockRejectedValue(
        new Error("Reset throw"),
      );

      await supertest(app)
        .post("/auth/reset-password")
        .send({ token: "t", password: "p" });

      expect(errorLogOf(loggerSpy)).toEqual(SAFE_ERROR_LOG);
      loggerSpy.mockRestore();
    });

    it("should compile HOME_URL_HOST_REGEX using the hostname (Line 43)", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["http://my-home-domain.com", "https://my-home-domain.com"],
        configurable: true,
      });

      web.homeRedirectUri = "http://my-home-domain.com";

      const mockUserAuthUseCase = mock<UserAuthUseCase>();
      const mockUserPasswordUseCase = mock<UserPasswordUseCase>();
      const mockUserManagementUseCase = mock<UserManagementUseCase>();
      const mockUserQueryUseCase = mock<UserQueryUseCase>();

      const testApp = express();
      testApp.use(express.json());
      testApp.use(cookieParser("secret"));
      testApp.use(
        "/auth-regex",
        createAuthRouter({
          userAuthUseCase: mockUserAuthUseCase,
          userPasswordUseCase: mockUserPasswordUseCase,
          userManagementUseCase: mockUserManagementUseCase,
          userQueryUseCase: mockUserQueryUseCase,
          mfaSignIn: noMfaSignIn,
          accessJournal,
          web,
        }),
      );

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel<User>("signIn").withResponse(
        mockUser,
      );
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      mockUserAuthUseCase.signIn.mockResolvedValue(expectedResponse);

      const response = await supertest(testApp)
        .post("/auth-regex/sign-in")
        .set("Cookie", ["redirectTo=http://my-home-domain.com/dashboard"])
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.redirect).toBe(
        "http://my-home-domain.com/dashboard",
      );

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should call logger.err with getSessionInfo when invalid redirect is passed during refresh (Line 208)", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

      const mockToken = "valid-token";
      const mockUserPayload = {
        sub: "user-123",
        exp: 1000,
        iat: Math.floor(Date.now() / 1000),
        roles: ["admin"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);
      const sessionUser = {
        id: "user-123",
        name: "Admin User",
        user: "admin",
        email: "admin@example.com",
        roles: ["admin"],
      };
      const refreshedResponse = new ResponseModel(
        "getSessionInfo",
      ).withResponse(
        User.builder().setId("user-123").setName("Admin User").build(),
      );

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      vi.mocked(sessionInfoToSessionUser).mockReturnValue(sessionUser);
      (UserQueryUseCase.prototype.sessionUser as Mock).mockResolvedValue(
        refreshedResponse,
      );
      vi.mocked(createJwt).mockResolvedValue("new-jwt-token");

      const response = await supertest(app)
        .get("/auth/session-info")
        .set("Cookie", ["redirectTo=http://[invalid-url]"]);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "getSessionInfo Invalid URL: http://[invalid-url]",
        ),
      );
      loggerSpy.mockRestore();
    });

    it("should verify permissions are passed correctly to hasPermissions middleware (Lines 445, 468, 501)", () => {
      vi.mocked(hasPermissions).mockClear();

      createAuthRouter({
        userAuthUseCase: mock<UserAuthUseCase>(),
        userPasswordUseCase: mock<UserPasswordUseCase>(),
        userManagementUseCase: mock<UserManagementUseCase>(),
        userQueryUseCase: mock<UserQueryUseCase>(),
        mfaSignIn: noMfaSignIn,
        accessJournal,
        web,
      });

      const calls = vi.mocked(hasPermissions).mock.calls;
      expect(calls).toHaveLength(4);
      // POST /sign-out-everywhere (EV-163), then the account routes
      expect(calls[0]?.[0]).toEqual(["my-account::update"]);
      expect(calls[1]?.[0]).toEqual(["my-account::query"]);
      expect(calls[2]?.[0]).toEqual(["my-account::update"]);
      expect(calls[3]?.[0]).toEqual(["my-account::update"]);
    });

    it("should handle local redirect origin containing fallback hostname but is actually external (Line 43)", async () => {
      const mockUserAuthUseCase = mock<UserAuthUseCase>();
      const mockUserPasswordUseCase = mock<UserPasswordUseCase>();
      const mockUserManagementUseCase = mock<UserManagementUseCase>();
      const mockUserQueryUseCase = mock<UserQueryUseCase>();

      const testApp = express();
      testApp.use(express.json());
      testApp.use(cookieParser("secret"));
      testApp.use(
        "/auth-anchor",
        createAuthRouter({
          userAuthUseCase: mockUserAuthUseCase,
          userPasswordUseCase: mockUserPasswordUseCase,
          userManagementUseCase: mockUserManagementUseCase,
          userQueryUseCase: mockUserQueryUseCase,
          mfaSignIn: noMfaSignIn,
          accessJournal,
          web,
        }),
      );

      const mockUser = User.builder()
        .setId("user-123")
        .setName("John Doe")
        .build();
      const expectedResponse = new ResponseModel<User>("signIn").withResponse(
        mockUser,
      );
      vi.mocked(createJwt).mockResolvedValue("jwt-token");
      mockUserAuthUseCase.signIn.mockResolvedValue(expectedResponse);

      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: [
          "http://localhost.external.com",
          "https://localhost.external.com",
        ],
        configurable: true,
      });

      const response = await supertest(testApp)
        .post("/auth-anchor/sign-in")
        .set("Cookie", ["redirectTo=http://localhost.external.com/dashboard"])
        .send({ email: "john@example.com", password: "Password123!" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.redirect).toBe(
        "http://localhost.external.com/dashboard",
      );

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("keeps an https address of an allowed site as the redirect", async () => {
      const originalOrigins = EnvVars.CORS.AllowedOrigins;
      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: ["https://allowed-origin.com"],
        configurable: true,
      });

      const response = await supertest(app)
        .post("/auth/redirects")
        .set("Origin", REDIRECT_CALLER)
        .send({ url: "https://allowed-origin.com/#/users" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const cookies = parseCookies(response);
      const redirectCookie = cookies.find((c) => c.includes("redirectTo="));
      expect(decodeURIComponent(redirectCookie ?? "")).toContain(
        "redirectTo=https://allowed-origin.com/#/users",
      );

      Object.defineProperty(EnvVars.CORS, "AllowedOrigins", {
        value: originalOrigins,
        configurable: true,
      });
    });

    it("should treat user as guest if roles contains GUEST alongside other roles (Line 171 ME)", async () => {
      const mockToken = "guest-token";
      const mockUserPayload = {
        sub: "guest-123",
        exp: 9999999999,
        iat: Math.floor(Date.now() / 1000),
        roles: ["GUEST", "other-role"],
      } as SessionInfo;
      const validationResponse = new SecurityResponseModel<SessionInfo>({
        transactionId: "getSessionInfo",
      }).withResponse(mockUserPayload);

      const mockDomainUser = User.builder()
        .setId("guest-123")
        .setName("Guest User")
        .setRoles(["guest", "other-role"])
        .build();

      vi.mocked(getToken).mockReturnValue(mockToken);
      vi.mocked(validateToken).mockResolvedValue(validationResponse);
      vi.mocked(isSessionExpired).mockReturnValue(true);
      (UserAuthUseCase.prototype.getGuestData as Mock).mockResolvedValue(
        new ResponseModel<User>("getSessionInfo").withResponse(mockDomainUser),
      );
      vi.mocked(createJwt).mockResolvedValue("guest-jwt");

      const response = await supertest(app).get("/auth/session-info");
      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(UserAuthUseCase.prototype.getGuestData).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "getSessionInfo",
          data: "guest-123",
        }),
      );
      expect(UserQueryUseCase.prototype.sessionUser).not.toHaveBeenCalled();
    });
  });
});
