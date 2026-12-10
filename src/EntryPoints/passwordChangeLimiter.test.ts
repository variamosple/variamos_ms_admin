import express from "express";
import supertest from "supertest";
import {
  NO_PASSWORD_TO_CHANGE,
  WRONG_CURRENT_PASSWORD,
} from "#src/Domain/User/Entity/PasswordUpdate.js";
import {
  passwordChangeLimiter,
  RATE_LIMITS,
  WRONG_PASSWORD_LOCAL,
} from "./RateLimits.js";

/**
 * The password change counts wrong current passwords per account (AUTH-09):
 * the route marks them, the limiter refuses past the limit.
 */
function createApp(answer: { message: string; status: number }) {
  const app = express();
  app.use(express.json());
  app.put(
    "/auth/password-update",
    (req, _res, next) => {
      const id = req.get("X-Test-Account");
      if (id) req.user = { id } as typeof req.user;
      next();
    },
    passwordChangeLimiter(),
    (_req, res) => {
      res.locals[WRONG_PASSWORD_LOCAL] =
        answer.message === WRONG_CURRENT_PASSWORD;
      res.status(answer.status).json({ message: answer.message });
    },
  );
  return app;
}

const change = (app: express.Express, account = "user-1") =>
  supertest(app).put("/auth/password-update").set("X-Test-Account", account);

const { limit } = RATE_LIMITS.passwordChangeFailuresPerAccount;

describe("passwordChangeLimiter (AUTH-09)", () => {
  it("refuses an account past its wrong current passwords", async () => {
    const answer = { message: WRONG_CURRENT_PASSWORD, status: 400 };
    const app = createApp(answer);
    for (let i = 0; i < limit; i++) {
      expect((await change(app)).status).toBe(400);
    }

    // Even the right password waits: the count is per account
    answer.message = "";
    answer.status = 200;
    const refused = await change(app);

    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      transactionId: "passwordUpdate",
      errorCode: "TOO_MANY_REQUESTS",
    });
    expect(refused.headers["retry-after"]).toBeDefined();
  });

  it("counts each account apart", async () => {
    const app = createApp({ message: WRONG_CURRENT_PASSWORD, status: 400 });
    for (let i = 0; i < limit; i++) await change(app, "user-1");

    expect((await change(app, "user-1")).status).toBe(429);
    expect((await change(app, "user-2")).status).toBe(400);
  });

  it("does not count a new password the policy refuses", async () => {
    const app = createApp({
      message: "Password must be between 8 and 64 characters long.",
      status: 400,
    });

    for (let i = 0; i < limit + 3; i++) {
      expect((await change(app)).status).toBe(400);
    }
  });

  it("does not count the refusal of an account without a password (EV-162)", async () => {
    const app = createApp({ message: NO_PASSWORD_TO_CHANGE, status: 400 });

    for (let i = 0; i < limit + 3; i++) {
      expect((await change(app)).status).toBe(400);
    }
  });

  it("does not count successful changes", async () => {
    const app = createApp({ message: "", status: 200 });

    for (let i = 0; i < limit + 3; i++) {
      expect((await change(app)).status).toBe(200);
    }
  });
});
