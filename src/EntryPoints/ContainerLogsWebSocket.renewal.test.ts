import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  initKeyStore,
  validateRolesAndPermissions,
} from "@variamosple/variamos-security";
import cookieParser from "cookie-parser";
import express from "express";
import supertest from "supertest";
import { mock } from "vitest-mock-extended";
import { WebSocket } from "ws";
import logger from "#src/common/logger.js";
import type { IAccessJournal } from "#src/Domain/Activity/IAccessJournal.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { MfaSignInUseCase } from "#src/Domain/Mfa/UseCase/MfaSignInUseCase.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import type { UserAuthUseCase } from "#src/Domain/User/UseCase/UserAuthUseCase.js";
import type { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import type { UserPasswordUseCase } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { webSettingsFromEnv } from "#src/webSettings.js";
import { AUTH_ROUTE, createAuthRouter } from "./AuthRouter.js";
import {
  attachContainerLogsWebSocket,
  CONTAINER_LOGS_PERMISSION,
  checkLogsSessionAgain,
} from "./ContainerLogsWebSocket.js";
import { createSessionJwt } from "./sessionToken.js";

// The whole chain, with signed tokens of one second: the socket opened with
// a token, the page that renews its session once that token has expired, and
// the account read again by the socket. The socket used to close at the
// expiry of its first token, telling the page to sign in again while its
// session was being renewed (ADM-socket-expiration).

const ORIGIN = "https://app.variamos.com";
const TOKEN_SECONDS = 1;

const accountWith = (permissions: string[]) =>
  User.builder()
    .setId("admin-1")
    .setName("Admin")
    .setEmail("admin@example.com")
    .setUser("admin")
    .setIsEnabled(true)
    .setIsDeleted(false)
    .setRoles(["Administrator"])
    .setPermissions(permissions)
    .build();

const wait = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("logs socket across a session renewal (ADM-socket-expiration)", () => {
  const users = mock<IUserRepository>();
  let server: Server;
  let port: number;
  let keyDir: string;
  let previousLifetime: string | undefined;

  beforeAll(async () => {
    // A key pair of the test alone, written where the library reads it
    keyDir = mkdtempSync(join(tmpdir(), "logs-renewal-"));
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    writeFileSync(join(keyDir, "private.pem"), privateKey);
    writeFileSync(join(keyDir, "public.pem"), publicKey);
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", join(keyDir, "private.pem"));
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", join(keyDir, "public.pem"));
    // Read when each token is signed, in the tests: vi.stubEnv would be undone
    // before them
    previousLifetime = process.env.VARIAMOS_JWT_EXP_IN_SECONDS;
    process.env.VARIAMOS_JWT_EXP_IN_SECONDS = String(TOKEN_SECONDS);
    await initKeyStore();

    const accounts = new UserQueryUseCase(users);
    const web = webSettingsFromEnv().auth;
    const app = express();
    app.use(cookieParser());
    app.use(
      AUTH_ROUTE,
      createAuthRouter({
        userAuthUseCase: mock<UserAuthUseCase>(),
        userPasswordUseCase: mock<UserPasswordUseCase>(),
        userManagementUseCase: mock<UserManagementUseCase>(),
        userQueryUseCase: accounts,
        mfaSignIn: mock<MfaSignInUseCase>(),
        accessJournal: mock<IAccessJournal>(),
        // The session may be renewed for an hour after its first token
        web: { ...web, cookie: { ...web.cookie, maxAge: 3_600_000 } },
      }),
    );
    server = createServer(app);
    attachContainerLogsWebSocket(server, {
      isAllowedOrigin: (origin) => origin === ORIGIN,
      checkAccess: (token) =>
        validateRolesAndPermissions(token, [CONTAINER_LOGS_PERMISSION]),
      checkSessionAgain: (accountId) =>
        checkLogsSessionAgain(accounts, accountId),
      watchLogs: async () => {
        const stream = new PassThrough();
        const timer = setInterval(() => stream.write("tick\n"), 100);
        stream.on("close", () => clearInterval(timer));
        return new ResponseModel<NodeJS.ReadableStream>("tx").withResponse(
          stream,
        );
      },
    });
    await new Promise<void>((resolve) => {
      server.listen(0, resolve);
    });
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    users.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx").withResponse(
        accountWith([CONTAINER_LOGS_PERMISSION]),
      ),
    );
  });

  afterAll(async () => {
    if (previousLifetime === undefined) {
      delete process.env.VARIAMOS_JWT_EXP_IN_SECONDS;
    } else {
      process.env.VARIAMOS_JWT_EXP_IN_SECONDS = previousLifetime;
    }
    await new Promise((resolve) => {
      server.close(resolve);
    });
    rmSync(keyDir, { recursive: true, force: true });
  });

  // A socket opened with a fresh token, following the logs
  const openLogs = async () => {
    const token = await createSessionJwt({
      id: "admin-1",
      name: "Admin",
      email: "admin@example.com",
      user: "admin",
      roles: ["Administrator"],
      permissions: [CONTAINER_LOGS_PERMISSION],
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
      origin: ORIGIN,
      headers: { Cookie: `authToken=${token}` },
    });
    const errors: unknown[] = [];
    let lines = 0;
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type: string };
      if (message.type === "line") lines += 1;
      else errors.push(message);
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on("close", (code, reason) =>
        resolve({ code, reason: reason.toString() }),
      );
    });
    await new Promise((resolve) => {
      ws.on("open", resolve);
    });
    ws.send(JSON.stringify({ microserviceId: "variamos_ms_admin" }));
    return { ws, token, errors, closed, lines: () => lines };
  };

  it("keeps the socket open after its token expired, while the page renews the session", async () => {
    const logs = await openLogs();

    // Past the expiry of the first token, the page renews its session
    await wait(TOKEN_SECONDS * 1000 + 1200);
    const renewal = await supertest(server)
      .get(`${AUTH_ROUTE}/session-info`)
      .set("Cookie", `authToken=${logs.token}`);
    const linesAtRenewal = logs.lines();
    await wait(500);

    expect(renewal.status).toBe(200);
    expect(String(renewal.headers["set-cookie"])).toContain("authToken=");
    expect(logs.ws.readyState).toBe(WebSocket.OPEN);
    expect(logs.errors).toEqual([]);
    expect(logs.lines()).toBeGreaterThan(linesAtRenewal);
    // The socket read the account again at the expiry of its token
    expect(users.findSessionUser).toHaveBeenCalledWith(
      expect.objectContaining({ data: "admin-1" }),
    );
    logs.ws.close();
  }, 15_000);

  it("closes the socket once the account no longer holds the logs permission", async () => {
    const logs = await openLogs();
    users.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx").withResponse(accountWith([])),
    );

    await expect(logs.closed).resolves.toEqual({
      code: 1008,
      reason: "Access denied",
    });
    expect(logs.errors).toEqual([
      {
        type: "error",
        code: "access-denied",
        message: "Your account may not read the logs of the services.",
      },
    ]);
  }, 15_000);
});
