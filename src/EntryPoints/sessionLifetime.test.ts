import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJwt,
  initKeyStore,
  isAuthenticated,
  type SessionUser,
} from "@variamosple/variamos-security";
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { mock } from "vitest-mock-extended";
import type { IAccessJournal } from "#src/Domain/Activity/IAccessJournal.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { MfaSignInUseCase } from "#src/Domain/Mfa/UseCase/MfaSignInUseCase.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { SESSION_MAX_AGE_SECONDS } from "#src/Domain/Session/SessionLimits.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { IUserPasswordRepository } from "#src/Domain/User/IUserPasswordRepository.js";
import type { UserAuthUseCase } from "#src/Domain/User/UseCase/UserAuthUseCase.js";
import { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import type { UserPasswordUseCase } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import type { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { createAuthRouter } from "./AuthRouter.js";
import { sessionCutoff } from "./sessionCutoff.js";

/*
 * The lifetime of a session, from the browser's side (EV-163, ADR-0139): a
 * session ends 7 days after its sign-in however often it is renewed, and a
 * cut ends every session of the account opened before it. Real keys, real
 * tokens; only the clock and the database are simulated.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const ACCOUNT = "4b0c3b1e-0000-4000-8000-000000000042";

const sessionUser: SessionUser = {
  id: ACCOUNT,
  name: "Ada Lovelace",
  user: "ada",
  email: "ada@example.com",
  roles: ["User"],
  permissions: ["my-account::query", "my-account::update"],
};
const guest: SessionUser = {
  ...sessionUser,
  id: "guest-7",
  roles: ["Guest"],
  permissions: ["my-account::update"],
};

/** The cutoffs of user_session_cutoff, kept in memory. */
class MemoryCutoffs implements ISessionCutoffRepository {
  public readonly rows = new Map<string, number>();
  public failing = false;

  public async cutAll(userId: string, atSeconds: number): Promise<void> {
    this.rows.set(userId, Math.max(this.rows.get(userId) ?? 0, atSeconds));
  }

  public async cutoffOf(userId: string): Promise<number | null> {
    if (this.failing) throw new Error("database down");
    return this.rows.get(userId) ?? null;
  }
}

const account = User.builder()
  .setId(ACCOUNT)
  .setName(sessionUser.name)
  .setUser(sessionUser.user)
  .setEmail(sessionUser.email)
  .setRoles(sessionUser.roles)
  .setPermissions(sessionUser.permissions)
  .build();

const payloadOf = (token: string) =>
  JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
  ) as { auth_time?: number; iat: number };

const cookieOf = (response: request.Response): string | undefined => {
  const header = response.headers["set-cookie"] as unknown as
    | string[]
    | undefined;
  return header
    ?.find((cookie) => cookie.startsWith("authToken="))
    ?.split(";")[0]
    ?.slice("authToken=".length);
};

describe("session lifetime (EV-163, ADR-0139)", () => {
  let keyDir: string;
  let privatePem: string;
  let cutoffs: MemoryCutoffs;
  const start = new Date("2026-12-10T09:00:00Z");

  beforeAll(async () => {
    keyDir = mkdtempSync(join(tmpdir(), "session-lifetime-"));
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    privatePem = privateKey;
    writeFileSync(join(keyDir, "private.pem"), privateKey);
    writeFileSync(join(keyDir, "public.pem"), publicKey);
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", join(keyDir, "private.pem"));
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", join(keyDir, "public.pem"));
    vi.stubEnv("VARIAMOS_JWT_EXP_IN_SECONDS", "900");
    await initKeyStore();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    cutoffs = new MemoryCutoffs();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(keyDir, { recursive: true, force: true });
  });

  const appWith = () => {
    const queries = mock<UserQueryUseCase>();
    queries.sessionUser.mockResolvedValue(
      new ResponseModel<User>("t").withResponse(account),
    );
    const auth = mock<UserAuthUseCase>();
    auth.getGuestData.mockResolvedValue(
      new ResponseModel<User>("t").withResponse(
        User.builder()
          .setId(guest.id)
          .setName(guest.name)
          .setUser(guest.user)
          .setEmail(guest.email)
          .setRoles(guest.roles)
          .setPermissions(guest.permissions)
          .build(),
      ),
    );
    // The repository cuts the sessions with the new password
    const passwords = mock<IUserPasswordRepository>();
    passwords.updateUserPassword.mockImplementation(async (request) => {
      await cutoffs.cutAll(ACCOUNT, Math.floor(Date.now() / 1000));
      return new ResponseModel<void>(request.transactionId);
    });
    const management = new UserManagementUseCase(
      { accounts: mock(), passwords, sessions: cutoffs },
      { record: vi.fn().mockResolvedValue(undefined) },
      mock<ILogger>(),
    );
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(sessionCutoff(cutoffs));
    app.use(
      "/auth",
      createAuthRouter({
        userAuthUseCase: auth,
        userPasswordUseCase: mock<UserPasswordUseCase>(),
        userManagementUseCase: management,
        userQueryUseCase: queries,
        mfaSignIn: mock<MfaSignInUseCase>(),
        accessJournal: mock<IAccessJournal>(),
        web: {
          cookie: {
            domain: "localhost",
            path: "/",
            httpOnly: true,
            secure: false,
            maxAge: DAY_MS,
          },
          loginRedirectUri: "http://localhost:3000/login",
          homeRedirectUri: "http://localhost:3000",
          googleClientId: undefined,
        },
      }),
    );
    app.get("/protected", isAuthenticated, (req, res) => {
      res.json({ user: req.user?.id });
    });
    // A route open to everyone: what it sees of the session
    app.get("/open", (req, res) => {
      res.json({ cookie: req.cookies?.authToken ?? null });
    });
    app.use(
      (
        _error: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(500).json({ errorCode: "SYSTEM_ERROR" });
      },
    );
    return app;
  };

  const sessionInfo = (token: string) =>
    request(appWith())
      .get("/auth/session-info")
      .set("Cookie", `authToken=${token}`);

  describe("maximum age (B1)", () => {
    // Renews the session every `stepMs` until it is refused
    const renewUntilRefused = async (first: string, stepMs: number) => {
      let token = first;
      let renewals = 0;
      while (true) {
        vi.setSystemTime(Date.now() + stepMs);
        const response = await sessionInfo(token);
        if (response.status !== 200) return { response, renewals };
        token = cookieOf(response) as string;
        expect(payloadOf(token).auth_time).toBe(payloadOf(first).auth_time);
        renewals++;
      }
    };

    it("ends 7 days after the sign-in, even renewed every hour", async () => {
      const { response, renewals } = await renewUntilRefused(
        (await createJwt(sessionUser)) as string,
        HOUR_MS,
      );

      expect(response.status).toBe(401);
      expect(response.body.data).toEqual({ reason: "session-too-old" });
      // Renewed until the 7th day included, refused the hour after
      expect(renewals).toBe(SESSION_MAX_AGE_SECONDS / 3600);
      expect(Date.now() - start.getTime()).toBe(7 * DAY_MS + HOUR_MS);
    });

    it("also ends a guest's session", async () => {
      const { response, renewals } = await renewUntilRefused(
        (await createJwt(guest)) as string,
        12 * HOUR_MS,
      );

      expect(response.status).toBe(401);
      expect(response.body.data).toEqual({ reason: "session-too-old" });
      expect(renewals).toBe(14);
    });

    it("renews a token issued before auth_time, and gives it one", async () => {
      // Signed as variamos-security 0.2.0 did: no auth_time
      const issuedAt = Math.floor(start.getTime() / 1000);
      const legacy = [
        { alg: "RS256", kid: "private-signing-key" },
        {
          sub: ACCOUNT,
          name: sessionUser.name,
          userName: sessionUser.user,
          email: sessionUser.email,
          roles: sessionUser.roles,
          permissions: sessionUser.permissions,
          iat: issuedAt,
          exp: issuedAt + 900,
          iss: "variamos_ms_admin",
          aud: "variamos-platform",
        },
      ].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"));
      const signature = sign(
        "RSA-SHA256",
        Buffer.from(legacy.join(".")),
        createPrivateKey(privatePem),
      ).toString("base64url");
      vi.setSystemTime(start.getTime() + 16 * MINUTE_MS);

      const response = await sessionInfo(`${legacy.join(".")}.${signature}`);

      expect(response.status).toBe(200);
      expect(payloadOf(cookieOf(response) as string).auth_time).toBe(
        Math.floor(Date.now() / 1000),
      );
    });
  });

  describe("cut of the account (B2)", () => {
    const cutNow = () => cutoffs.cutAll(ACCOUNT, Math.floor(Date.now() / 1000));

    it("ends a session signed in before the cut, at session-info", async () => {
      const token = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + MINUTE_MS);
      await cutNow();

      const response = await sessionInfo(token);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({
        errorCode: "UNAUTHORIZED_ACCESS",
        message: "Your session has ended, please log in again.",
        data: { reason: "session-ended" },
      });
    });

    it("refuses it on the routes of the admin, by cookie or header", async () => {
      const token = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + MINUTE_MS);
      await cutNow();

      const byCookie = await request(appWith())
        .get("/protected")
        .set("Cookie", `authToken=${token}`);
      const byHeader = await request(appWith())
        .get("/protected")
        .set("Authorization", `Bearer ${token}`);

      expect(byCookie.status).toBe(401);
      expect(byHeader.status).toBe(401);
    });

    it("keeps a session signed in after the cut, or in its second", async () => {
      await cutNow();
      const sameSecond = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + MINUTE_MS);
      const later = (await createJwt(sessionUser)) as string;

      for (const token of [sameSecond, later]) {
        const response = await request(appWith())
          .get("/protected")
          .set("Cookie", `authToken=${token}`);
        expect(response.status).toBe(200);
      }
    });

    it("lets a cut session reach the routes open to everyone, without it", async () => {
      const token = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + MINUTE_MS);
      await cutNow();

      const response = await request(appWith())
        .get("/open")
        .set("Cookie", `authToken=${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ cookie: null });
    });

    it("leaves guests alone: they have no account to cut", async () => {
      cutoffs.failing = true;
      const token = (await createJwt(guest)) as string;

      const response = await request(appWith())
        .get("/protected")
        .set("Cookie", `authToken=${token}`);

      expect(response.status).toBe(200);
    });

    it("fails the request when the cutoff cannot be read", async () => {
      cutoffs.failing = true;
      const token = (await createJwt(sessionUser)) as string;

      const response = await request(appWith())
        .get("/protected")
        .set("Cookie", `authToken=${token}`);

      expect(response.status).toBe(500);
    });

    it("reads nothing for a request without a session", async () => {
      cutoffs.failing = true;

      const response = await request(appWith()).get("/open");

      expect(response.status).toBe(200);
    });
  });

  // The browser that changes its own password keeps its session (ADR-0139)
  describe("PUT /auth/password-update", () => {
    it("ends the other sessions and gives this browser a new token", async () => {
      const other = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + 2 * HOUR_MS - MINUTE_MS);
      const mine = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + 2 * HOUR_MS);

      const response = await request(appWith())
        .put("/auth/password-update")
        .set("Cookie", `authToken=${mine}`)
        .send({
          currentPassword: "Old-password-1",
          newPassword: "New-password-1!",
          passwordConfirmation: "New-password-1!",
        });

      expect(response.status).toBe(200);
      const renewed = cookieOf(response) as string;
      // A new sign-in: the password was just given
      expect(payloadOf(renewed).auth_time).toBe(Math.floor(Date.now() / 1000));
      vi.setSystemTime(start.getTime() + 2 * HOUR_MS + MINUTE_MS);
      const kept = await request(appWith())
        .get("/protected")
        .set("Cookie", `authToken=${renewed}`);
      expect(kept.status).toBe(200);
      for (const token of [other, mine]) {
        const ended = await sessionInfo(token);
        expect(ended.body.data).toEqual({ reason: "session-ended" });
      }
    });
  });

  describe("POST /auth/sign-out-everywhere", () => {
    it("ends every session of the account, this one included", async () => {
      const other = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + HOUR_MS);
      const mine = (await createJwt(sessionUser)) as string;
      vi.setSystemTime(start.getTime() + HOUR_MS + MINUTE_MS);

      const response = await request(appWith())
        .post("/auth/sign-out-everywhere")
        .set("Cookie", `authToken=${mine}`);

      expect(response.status).toBe(200);
      expect(response.body.errorCode).toBeUndefined();
      // The cookie of this browser is cleared
      expect(cookieOf(response)).toBe("");
      vi.setSystemTime(start.getTime() + HOUR_MS + 2 * MINUTE_MS);
      for (const token of [other, mine]) {
        const after = await sessionInfo(token);
        expect(after.status).toBe(401);
        expect(after.body.data).toEqual({ reason: "session-ended" });
      }
    });

    it("refuses a guest: there is no account to cut", async () => {
      const token = (await createJwt(guest)) as string;

      const response = await request(appWith())
        .post("/auth/sign-out-everywhere")
        .set("Cookie", `authToken=${token}`);

      expect(response.status).toBe(403);
      expect(cutoffs.rows.size).toBe(0);
    });

    it("refuses a request without a session", async () => {
      const response = await request(appWith()).post(
        "/auth/sign-out-everywhere",
      );

      expect(response.status).toBe(401);
      expect(cutoffs.rows.size).toBe(0);
    });
  });
});
