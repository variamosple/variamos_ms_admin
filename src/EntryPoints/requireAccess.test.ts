import express from "express";
import supertest from "supertest";
import logger from "#src/common/logger.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  type AccessGuard,
  requireAccess,
  withAccess,
} from "./requireAccess.js";
import { toUserId } from "./routeIds.js";

const TARGET = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";

function createApp(guard: AccessGuard) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "operator-1" } as never;
    next();
  });
  app.post(
    "/users/:userId/disable",
    requireAccess(guard, (req) => {
      const userId = toUserId(req.params.userId);
      return userId ? { kind: "disable-account", userId } : null;
    }),
    (_req, res) => {
      res.status(200).json({ reached: true });
    },
  );
  return app;
}

describe("requireAccess", () => {
  it("passes the session user and the check to the guard, then continues", async () => {
    const authorize = vi.fn().mockResolvedValue(new ResponseModel("a"));

    const response = await supertest(createApp({ authorize })).post(
      `/users/${TARGET}/disable`,
    );

    expect(response.status).toBe(200);
    expect(authorize).toHaveBeenCalledWith("operator-1", {
      kind: "disable-account",
      userId: TARGET,
    });
  });

  it("answers 403 with the guard response when refused", async () => {
    const refusal = new ResponseModel<void>("authorizeAccess").withError(
      DomainErrorCodes.FORBIDDEN,
      "You cannot perform this action on your own account.",
    );

    const response = await supertest(
      createApp({ authorize: vi.fn().mockResolvedValue(refusal) }),
    ).post(`/users/${TARGET}/disable`);

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      errorCode: "FORBIDDEN",
      message: "You cannot perform this action on your own account.",
    });
  });

  it("answers 500 when the guard fails", async () => {
    vi.spyOn(logger, "err").mockImplementation(() => {});

    const response = await supertest(
      createApp({ authorize: vi.fn().mockRejectedValue(new Error("db down")) }),
    ).post(`/users/${TARGET}/disable`);

    expect(response.status).toBe(500);
    vi.restoreAllMocks();
  });

  // EV-144 lot 1 (AUTH-01, AUTH-02): a request the guard cannot read never
  // reaches the handler, which would read it another way
  it.each(["3.5", "3e1", "abc", `{${TARGET}}`])(
    "answers 400 for the id %s, without the guard or the handler",
    async (id) => {
      const authorize = vi.fn();

      const response = await supertest(createApp({ authorize })).post(
        `/users/${id}/disable`,
      );

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ errorCode: "INVALID_INPUT" });
      expect(response.body.reached).toBeUndefined();
      expect(authorize).not.toHaveBeenCalled();
    },
  );
});

describe("withAccess", () => {
  it("runs authorize and the handler inside runSerialized and writes the response after commit", async () => {
    const events: string[] = [];
    const guard: AccessGuard = {
      authorize: vi.fn(async () => {
        events.push("authorize");
        return new ResponseModel<void>("a");
      }),
      runSerialized: vi.fn(async (work) => {
        events.push("lock:start");
        const result = await work();
        events.push("lock:commit");
        return result;
      }),
    };

    const app = express();
    app.use((req, res, next) => {
      req.user = { id: "operator-1" } as never;
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        events.push("respond");
        return originalJson(body);
      }) as typeof res.json;
      next();
    });
    app.put(
      "/users/:userId/disable",
      withAccess(
        guard,
        "disableUser",
        (req: express.Request<{ userId: string }>) => {
          const userId = toUserId(req.params.userId);
          return userId ? { kind: "disable-account" as const, userId } : null;
        },
        async (_req, check) => {
          events.push(`mutate:${check.userId}`);
          return { status: 200, body: { ok: true } };
        },
      ),
    );

    const response = await supertest(app).put(`/users/${TARGET}/disable`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(events).toEqual([
      "lock:start",
      "authorize",
      `mutate:${TARGET}`,
      "lock:commit",
      "respond",
    ]);
  });

  it("answers 500 with the route transactionId when the handler throws inside the lock", async () => {
    vi.spyOn(logger, "err").mockImplementation(() => {});
    const guard: AccessGuard = {
      authorize: vi.fn(async () => new ResponseModel<void>("a")),
      runSerialized: vi.fn(async (work) => await work()),
    };

    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: "operator-1" } as never;
      next();
    });
    app.put(
      "/users/:userId/disable",
      withAccess(
        guard,
        "disableUser",
        (req: express.Request<{ userId: string }>) => {
          const userId = toUserId(req.params.userId);
          return userId ? { kind: "disable-account" as const, userId } : null;
        },
        async () => {
          throw new Error("db down");
        },
      ),
    );

    const response = await supertest(app).put(`/users/${TARGET}/disable`);

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ transactionId: "disableUser" });
    vi.restoreAllMocks();
  });
});
