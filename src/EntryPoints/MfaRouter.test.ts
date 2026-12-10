import express, { type RequestHandler } from "express";
import request from "supertest";
import { mock } from "vitest-mock-extended";
import logger from "#src/common/logger.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { UserMfaUseCase } from "#src/Domain/Mfa/UseCase/UserMfaUseCase.js";
import { createMfaRouter, MFA_ROUTE } from "./MfaRouter.js";
import { RATE_LIMITS } from "./RateLimits.js";

const useCase = mock<UserMfaUseCase>();
const trustedDevices = { forgetAll: vi.fn(async (_userId: string) => 2) };
// Gives the browser a new token after its owner turned the factor off
const keepSession = vi.fn(async () => true);

const ANA = {
  id: "user-1",
  name: "Ana",
  user: "ana",
  email: "ana@example.test",
  roles: ["Viewer"],
};

/** The session check as hasPermissions does it, with the permissions seen. */
function appWith(user?: object) {
  const required: string[][] = [];
  const guard = (permissions: string[]): RequestHandler => {
    required.push(permissions);
    return (req, _res, next) => {
      (req as { user?: unknown }).user = user;
      next();
    };
  };
  const app = express();
  app.use(express.json());
  app.use(
    MFA_ROUTE,
    createMfaRouter(useCase, trustedDevices, keepSession, guard),
  );
  return { app, required };
}

const ok = <T>(data: T) =>
  new ResponseModel<T>("t").withResponse(data as never);
const failed = (code: DomainErrorCodes, message = "no") =>
  new ResponseModel<never>("t").withError(code, message);

describe("MfaRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks my-account::query to read and my-account::update to change", () => {
    const { required } = appWith(ANA);

    expect(required).toEqual([
      ["my-account::query"],
      ["my-account::update"],
      ["my-account::update"],
      ["my-account::update"],
      ["my-account::update"],
      ["my-account::update"],
    ]);
  });

  it("gives the status, never cached", async () => {
    useCase.status.mockResolvedValue(
      ok({
        available: true,
        enabled: false,
        recoveryCodesRemaining: 0,
        proof: "email" as const,
      }),
    );

    const response = await request(appWith(ANA).app).get(MFA_ROUTE).expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.data).toEqual({
      available: true,
      enabled: false,
      recoveryCodesRemaining: 0,
      proof: "email",
    });
    expect(useCase.status).toHaveBeenCalledWith("getMfaStatus", "user-1");
  });

  it.each([
    ["a guest", { ...ANA, id: "guest-uuid", roles: ["Guest"] }],
    ["no session", undefined],
  ])("refuses %s", async (_label, user) => {
    const response = await request(appWith(user).app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ password: "x" })
      .expect(403);

    expect(response.body.errorCode).toBe("FORBIDDEN");
    expect(useCase.startEnrollment).not.toHaveBeenCalled();
  });

  it("starts the enrollment for the session user", async () => {
    useCase.startEnrollment.mockResolvedValue(
      ok({ otpauthUri: "otpauth://totp/x", secret: "ABC" }),
    );

    const response = await request(appWith(ANA).app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ password: "Right-pass-1", userId: "someone-else" })
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(useCase.startEnrollment).toHaveBeenCalledWith(
      "startMfaEnrollment",
      "user-1",
      "ana@example.test",
      { password: "Right-pass-1" },
    );
  });

  it.each([
    [`${MFA_ROUTE}/enrollment`, {}],
    [`${MFA_ROUTE}/enrollment`, { password: 42 }],
    [`${MFA_ROUTE}/enrollment`, { password: "x".repeat(129) }],
    [`${MFA_ROUTE}/enrollment/confirm`, { code: "" }],
    [`${MFA_ROUTE}/enrollment/confirm`, { code: "   " }],
    [`${MFA_ROUTE}/enrollment`, { password: "  " }],
    [`${MFA_ROUTE}/disable`, { password: "x" }],
    [`${MFA_ROUTE}/disable`, { code: "123456" }],
    [`${MFA_ROUTE}/enrollment`, { password: "x", emailCode: "12345678" }],
    [`${MFA_ROUTE}/disable`, { password: "x", emailCode: "1", code: "1" }],
    [`${MFA_ROUTE}/enrollment`, { emailCode: "" }],
    [`${MFA_ROUTE}/email-code`, {}],
    [`${MFA_ROUTE}/email-code`, { purpose: "sign-in" }],
  ])("refuses %s with %j", async (path, body) => {
    await request(appWith(ANA).app).post(path).send(body).expect(400);

    expect(useCase.sendEmailCode).not.toHaveBeenCalled();
    expect(useCase.startEnrollment).not.toHaveBeenCalled();
    expect(useCase.confirmEnrollment).not.toHaveBeenCalled();
    expect(useCase.disable).not.toHaveBeenCalled();
  });

  it("names the refused field, as the other routes do (DOC-26)", async () => {
    const res = await request(appWith(ANA).app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ password: 1 });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('The field "password" is invalid.');
  });

  it("keeps the password as typed, spaces included", async () => {
    useCase.startEnrollment.mockResolvedValue(
      ok({ otpauthUri: "otpauth://totp/x", secret: "ABC" }),
    );

    await request(appWith(ANA).app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ password: " Right-pass-1 " })
      .expect(200);

    expect(useCase.startEnrollment).toHaveBeenCalledWith(
      "startMfaEnrollment",
      "user-1",
      expect.anything(),
      { password: " Right-pass-1 " },
    );
  });

  it("counts a refused body as a failure of the account", async () => {
    const { app } = appWith(ANA);
    const { limit } = RATE_LIMITS.mfaFailuresPerAccount;
    for (let i = 0; i < limit; i++) {
      await request(app)
        .post(`${MFA_ROUTE}/enrollment/confirm`)
        .send({ code: "" })
        .expect(400);
    }

    const refused = await request(app)
      .post(`${MFA_ROUTE}/enrollment/confirm`)
      .send({ code: "123456" });

    expect(refused.status).toBe(429);
    expect(useCase.confirmEnrollment).not.toHaveBeenCalled();
  });

  it("passes the mailed code as the proof, on and off (AUTH-06)", async () => {
    useCase.startEnrollment.mockResolvedValue(
      ok({ otpauthUri: "otpauth://totp/x", secret: "ABC" }),
    );
    useCase.disable.mockResolvedValue(ok(null));
    const { app } = appWith(ANA);

    await request(app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ emailCode: "12345678" })
      .expect(200);
    await request(app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ emailCode: "87654321", code: "654321" })
      .expect(200);

    expect(useCase.startEnrollment).toHaveBeenCalledWith(
      "startMfaEnrollment",
      "user-1",
      "ana@example.test",
      { emailCode: "12345678" },
    );
    expect(useCase.disable).toHaveBeenCalledWith(
      "disableMfa",
      "user-1",
      { emailCode: "87654321" },
      "654321",
    );
  });

  // Its other sessions end with the factor; this browser keeps its own
  // (EV-163, ADR-0139)
  it("keeps this browser's session once the factor is off, only then", async () => {
    const { app } = appWith(ANA);
    useCase.disable.mockResolvedValueOnce(
      failed(DomainErrorCodes.INVALID_INPUT, "The code is incorrect."),
    );
    await request(app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ password: "x", code: "000000" })
      .expect(400);
    expect(keepSession).not.toHaveBeenCalled();

    useCase.disable.mockResolvedValueOnce(ok(null));
    await request(app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ password: "x", code: "654321" })
      .expect(200);
    expect(keepSession).toHaveBeenCalledOnce();
  });

  it("mails a code for the session user and shows the address masked", async () => {
    useCase.sendEmailCode.mockResolvedValue(
      ok({ sentTo: "ana@example.test", validForSeconds: 600 }),
    );

    const response = await request(appWith(ANA).app)
      .post(`${MFA_ROUTE}/email-code`)
      .send({ purpose: "disable", userId: "someone-else" })
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.data).toEqual({
      sentTo: "a***@example.test",
      validForSeconds: 600,
    });
    expect(useCase.sendEmailCode).toHaveBeenCalledWith(
      "sendMfaEmailCode",
      "user-1",
      "disable",
    );
  });

  it("limits the mails of an account", async () => {
    useCase.sendEmailCode.mockResolvedValue(
      ok({ sentTo: "ana@example.test", validForSeconds: 600 }),
    );
    const { app } = appWith(ANA);
    const { limit } = RATE_LIMITS.mfaEmailCodePerAccount;
    for (let i = 0; i < limit; i++) {
      await request(app)
        .post(`${MFA_ROUTE}/email-code`)
        .send({ purpose: "enrollment" })
        .expect(200);
    }

    const refused = await request(app)
      .post(`${MFA_ROUTE}/email-code`)
      .send({ purpose: "enrollment" });

    expect(refused.status).toBe(429);
    expect(useCase.sendEmailCode).toHaveBeenCalledTimes(limit);
  });

  it("confirms and turns off with the session user", async () => {
    useCase.confirmEnrollment.mockResolvedValue(
      ok({ recoveryCodes: ["aaaaa-bbbbb"] }),
    );
    useCase.disable.mockResolvedValue(ok(null));
    const { app } = appWith(ANA);

    await request(app)
      .post(`${MFA_ROUTE}/enrollment/confirm`)
      .send({ code: "123456" })
      .expect(200);
    await request(app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ password: "Right-pass-1", code: "654321" })
      .expect(200);

    expect(useCase.confirmEnrollment).toHaveBeenCalledWith(
      "confirmMfaEnrollment",
      "user-1",
      "123456",
    );
    expect(useCase.disable).toHaveBeenCalledWith(
      "disableMfa",
      "user-1",
      { password: "Right-pass-1" },
      "654321",
    );
  });

  it.each([
    [DomainErrorCodes.UNAVAILABLE, 503],
    [DomainErrorCodes.DUPLICATE_ENTITY, 409],
    [DomainErrorCodes.INVALID_INPUT, 400],
  ])("answers %s with %i", async (code, status) => {
    useCase.startEnrollment.mockResolvedValue(failed(code));

    await request(appWith(ANA).app)
      .post(`${MFA_ROUTE}/enrollment`)
      .send({ password: "x" })
      .expect(status);
  });

  it("refuses an account after five failures, on every route", async () => {
    useCase.confirmEnrollment.mockResolvedValue(
      failed(DomainErrorCodes.INVALID_INPUT, "The code is incorrect."),
    );
    useCase.disable.mockResolvedValue(ok(null));
    const { app } = appWith(ANA);
    const { limit } = RATE_LIMITS.mfaFailuresPerAccount;
    for (let i = 0; i < limit; i++) {
      await request(app)
        .post(`${MFA_ROUTE}/enrollment/confirm`)
        .send({ code: "000000" })
        .expect(400);
    }

    const refused = await request(app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ password: "x", code: "123456" });
    const other = await request(appWith({ ...ANA, id: "user-2" }).app)
      .post(`${MFA_ROUTE}/disable`)
      .send({ password: "x", code: "123456" });

    expect(refused.status).toBe(429);
    expect(refused.body.errorCode).toBe("TOO_MANY_REQUESTS");
    expect(other.status).toBe(200);
  });

  it("counts the failures of each account apart, in the same service", async () => {
    useCase.confirmEnrollment.mockResolvedValue(
      failed(DomainErrorCodes.INVALID_INPUT, "The code is incorrect."),
    );
    // One router, so one limiter: the account is read from the request
    const guard = (): RequestHandler => (req, _res, next) => {
      (req as { user?: unknown }).user = { ...ANA, id: req.get("x-user") };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(
      MFA_ROUTE,
      createMfaRouter(useCase, trustedDevices, keepSession, guard),
    );
    const confirm = (user: string) =>
      request(app)
        .post(`${MFA_ROUTE}/enrollment/confirm`)
        .set("x-user", user)
        .send({ code: "000000" });
    for (let i = 0; i < RATE_LIMITS.mfaFailuresPerAccount.limit; i++) {
      await confirm("user-1");
    }

    expect((await confirm("user-1")).status).toBe(429);
    expect((await confirm("user-2")).status).toBe(400);
  });

  it("does not count successful requests", async () => {
    useCase.confirmEnrollment.mockResolvedValue(ok({ recoveryCodes: [] }));
    const { app } = appWith(ANA);

    const attempts = RATE_LIMITS.mfaFailuresPerAccount.limit + 2;
    const statuses: number[] = [];
    for (let i = 0; i < attempts; i++) {
      const response = await request(app)
        .post(`${MFA_ROUTE}/enrollment/confirm`)
        .send({ code: "123456" });
      statuses.push(response.status);
    }

    expect(statuses).toEqual(new Array(attempts).fill(200));
  });

  it("answers an unexpected error without details", async () => {
    vi.spyOn(logger, "err").mockImplementation(() => {});
    useCase.status.mockRejectedValue(new Error("secret detail"));

    const response = await request(appWith(ANA).app).get(MFA_ROUTE).expect(500);

    expect(JSON.stringify(response.body)).not.toContain("secret detail");
  });

  it("forgets every trusted browser of the signed-in user", async () => {
    vi.spyOn(logger, "info").mockImplementation(() => {});

    const response = await request(appWith(ANA).app)
      .delete(`${MFA_ROUTE}/trusted-devices`)
      .expect(200);

    expect(response.body.data).toEqual({ removed: 2 });
    expect(trustedDevices.forgetAll).toHaveBeenCalledWith("user-1");
  });

  it("refuses a guest the trusted browsers", async () => {
    await request(appWith({ ...ANA, roles: ["Guest"] }).app)
      .delete(`${MFA_ROUTE}/trusted-devices`)
      .expect(403);

    expect(trustedDevices.forgetAll).not.toHaveBeenCalled();
  });
});
