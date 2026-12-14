import express from "express";
import supertest from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createHealthRouter, HEALTH_ROUTE } from "./HealthRouter.js";
import type { SessionSigningResult } from "./sessionSigningCheck.js";

// Lets every request through: authorizationMatrix.test.ts checks the
// permission of /health/details with the real variamos_security
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) =>
      next(),
}));

// Stands for the database, without a live PostgreSQL instance
const authenticate = vi.fn<() => Promise<void>>();
// Stands for the signing keys; they work unless a test says otherwise
const checkSessionSigning = vi.fn<() => Promise<SessionSigningResult>>(() =>
  Promise.resolve({ ok: true }),
);

// No mail waits nor was given up, unless a test says otherwise (ADM-N35)
const mailDelivery = vi.fn(() => ({
  pending: 0,
  abandoned: 0,
  lastAbandonedAt: null as string | null,
}));

// Three tasks, one failing, unless a test says otherwise (ADM-N51)
const backgroundTasks = vi.fn(() => ({ count: 3, failing: 1, stuck: 0 }));

describe("HealthRouter - Black-Box Contract & Resilience Tests", () => {
  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use(
      HEALTH_ROUTE,
      createHealthRouter(
        {
          database: authenticate,
          sessionSigning: checkSessionSigning,
          mail: mailDelivery,
          backgroundTasks,
        },
        () => "1.2.3",
      ),
    );
    return app;
  };

  it("should return HTTP 200 with UP status when database is reachable", async () => {
    authenticate.mockResolvedValueOnce();

    const app = buildApp();
    const response = await supertest(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("UP");
    expect(response.body.serviceName).toBe("variamos_ms_admin");
    expect(response.body.checks).toEqual({
      database: { status: "UP" },
      sessionSigning: { status: "UP" },
    });
  });

  // INF-14: without a session, the shared contract and nothing more
  it("gives the public only the contract, never the details", async () => {
    authenticate.mockResolvedValueOnce();
    mailDelivery.mockReturnValueOnce({
      pending: 2,
      abandoned: 3,
      lastAbandonedAt: "2026-11-23T10:00:00.000Z",
    });

    const response = await supertest(buildApp()).get("/health");

    expect(
      Object.keys(response.body).sort((a, b) => a.localeCompare(b)),
    ).toEqual([
      "checks",
      "serviceName",
      "status",
      "timestamp",
      "uptimeSeconds",
      "version",
    ]);
    for (const hidden of [
      "latencyMs",
      "mail",
      "backgroundTasks",
      "memory",
      "responseTimeMs",
    ]) {
      expect(JSON.stringify(response.body)).not.toContain(hidden);
    }
  });

  it("gives the details the latency of the database", async () => {
    authenticate.mockResolvedValueOnce();

    const response = await supertest(buildApp()).get("/health/details");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("UP");
    expect(response.body.serviceName).toBe("variamos_ms_admin");
    expect(response.body.checks.database).toEqual({
      status: "UP",
      latencyMs: expect.any(Number),
    });
    expect(response.body.checks.sessionSigning).toEqual({ status: "UP" });
  });

  // ADM-N51: the people who watch the service see the tasks, in numbers only
  it("shows the background tasks in numbers, without changing the status", async () => {
    authenticate.mockResolvedValueOnce();
    backgroundTasks.mockReturnValueOnce({ count: 8, failing: 2, stuck: 1 });

    const response = await supertest(buildApp()).get("/health/details");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("UP");
    expect(response.body.checks.backgroundTasks).toEqual({
      count: 8,
      failing: 2,
      stuck: 1,
    });
  });

  it("should return HTTP 503 with DEGRADED status when database authentication fails", async () => {
    authenticate.mockRejectedValueOnce(
      new Error("Database connection refused"),
    );

    const app = buildApp();
    const response = await supertest(app).get("/health");

    expect(response.status).toBe(503);
    expect(response.body.status).toBe("DEGRADED");
    expect(response.body.checks.database.status).toBe("DOWN");
  });

  // ADM-N01: the database answers, but no session can be opened
  it("returns HTTP 503 with DEGRADED status when no session token can be signed", async () => {
    authenticate.mockResolvedValueOnce();
    checkSessionSigning.mockResolvedValueOnce({
      ok: false,
      reason: "a session token cannot be signed (Error on jwt creation)",
    });

    const response = await supertest(buildApp()).get("/health");

    expect(response.status).toBe(503);
    expect(response.body.status).toBe("DEGRADED");
    expect(response.body.checks.database.status).toBe("UP");
    expect(response.body.checks.sessionSigning).toEqual({ status: "DOWN" });
    // The reason stays in the log of the service: /health is public
    expect(JSON.stringify(response.body)).not.toContain("jwt creation");
  });

  // The check after each deployment reads serviceName, status and
  // uptimeSeconds; the monitoring reads the whole contract (EV-108)
  it.each([
    ["reachable", () => authenticate.mockResolvedValueOnce()],
    [
      "unreachable",
      () => authenticate.mockRejectedValueOnce(new Error("refused")),
    ],
  ])(
    "keeps the shared /health contract when the database is %s",
    async (_case, setUp) => {
      setUp();

      const response = await supertest(buildApp()).get("/health");

      expect([200, 503]).toContain(response.status);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toMatchObject({
        serviceName: "variamos_ms_admin",
        status: expect.stringMatching(/^(UP|DEGRADED|DOWN)$/),
        version: expect.any(String),
        timestamp: expect.any(String),
        checks: expect.any(Object),
      });
      expect(Number.isInteger(response.body.uptimeSeconds)).toBe(true);
      expect(response.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    },
  );

  // ADM-N35: shown to the monitoring, never a reason to refuse a deployment
  it("shows the mails given up and stays UP", async () => {
    authenticate.mockResolvedValueOnce();
    mailDelivery.mockReturnValueOnce({
      pending: 2,
      abandoned: 3,
      lastAbandonedAt: "2026-11-23T10:00:00.000Z",
    });

    const response = await supertest(buildApp()).get("/health/details");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("UP");
    expect(response.body.checks.mail).toEqual({
      pending: 2,
      abandoned: 3,
      lastAbandonedAt: "2026-11-23T10:00:00.000Z",
    });
  });
});
