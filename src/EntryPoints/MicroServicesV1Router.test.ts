import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import supertest from "supertest";
import type { Mock } from "vitest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IConfigEventPublisher } from "#src/Domain/Configuration/Event/IConfigEventPublisher.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { MicroServiceConfigItem } from "#src/Domain/MicroService/Entity/MicroServiceConfigItem.js";
import { MicroServiceManagementUseCase } from "#src/Domain/MicroService/UseCase/MicroServiceManagementUseCase.js";
import { MicroServiceQueryUseCase } from "#src/Domain/MicroService/UseCase/MicroServiceQueryUseCase.js";
import { createMicroServicesRouter } from "./MicroServicesV1Router.js";

// Mock dependencies
vi.mock("#src/Domain/MicroService/UseCase/MicroServiceQueryUseCase");
vi.mock("#src/Domain/MicroService/UseCase/MicroServiceManagementUseCase");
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

import type { MicroServiceRepositories } from "#src/Domain/MicroService/Repository/MicroServiceRepositories.js";

const DEFAULT_OPERATOR = "operator-1";

describe("MicroServicesV1Router Integration Tests - Extended Coverage", () => {
  let app: express.Application;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    // Test-only stand-in for the session: the user comes from two headers,
    // a default one otherwise; x-test-no-user leaves the request without one
    app.use((req, _res, next) => {
      if (!req.header("x-test-no-user")) {
        (req as { user?: { email?: string; id?: string } }).user = {
          email: req.header("x-test-user-email") ?? "default@example.com",
          id: req.header("x-test-user-id") ?? DEFAULT_OPERATOR,
        };
      }
      next();
    });
    const mockQueryUseCase = new MicroServiceQueryUseCase(
      mock<MicroServiceRepositories>(),
    );
    const mockManagementUseCase = new MicroServiceManagementUseCase({
      repositories: mock<MicroServiceRepositories>(),
      logger: mock<ILogger>(),
      configurationRepository: mock<IConfigurationRepository>(),
      configEventPublisher: mock<IConfigEventPublisher>(),
      journal: mock<IActivityJournal>(),
    });
    app.use(
      "/v1/micro-services",
      createMicroServicesRouter(mockQueryUseCase, mockManagementUseCase),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /v1/micro-services", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "queryMicroService",
      ).withResponse([]);
      (
        MicroServiceQueryUseCase.prototype.queryMicroServices as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .get("/v1/micro-services")
        .query({ pageNumber: 1, pageSize: 10, name: "test" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        MicroServiceQueryUseCase.prototype.queryMicroServices,
      ).toHaveBeenCalledTimes(1);
      expect(
        MicroServiceQueryUseCase.prototype.queryMicroServices,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "queryMicroService" }),
      );
    });

    it("should return error status code when query fails", async () => {
      const expectedResponse = new ResponseModel("queryMicroService").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Query failed",
      );
      (
        MicroServiceQueryUseCase.prototype.queryMicroServices as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get("/v1/micro-services");

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when query throws an exception", async () => {
      (
        MicroServiceQueryUseCase.prototype.queryMicroServices as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).get("/v1/micro-services");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "queryMicroService" }),
      );
    });
  });

  describe("POST /v1/micro-services/check", () => {
    it("should return 200 when manual health check is triggered", async () => {
      const expectedResponse = new ResponseModel(
        "triggerMicroServicesHealthCheck",
      ).withResponse(null);
      (
        MicroServiceManagementUseCase.prototype.triggerHealthChecks as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .post("/v1/micro-services/check")
        .send({ serviceName: "vms_projects" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        MicroServiceManagementUseCase.prototype.triggerHealthChecks,
      ).toHaveBeenCalledTimes(1);
    });

    it("should return 500 when triggerHealthChecks throws an exception", async () => {
      (
        MicroServiceManagementUseCase.prototype.triggerHealthChecks as Mock
      ).mockRejectedValue(new Error("Unexpected failure"));

      const response = await supertest(app)
        .post("/v1/micro-services/check")
        .send({});

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("POST /v1/micro-services/:name/check", () => {
    it("should return 200 when single service check is triggered", async () => {
      const expectedResponse = new ResponseModel(
        "triggerMicroServiceHealthCheck",
      ).withResponse(null);
      (
        MicroServiceManagementUseCase.prototype.triggerHealthChecks as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).post(
        "/v1/micro-services/ms-auth/check",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 500 when single service check throws an error", async () => {
      (
        MicroServiceManagementUseCase.prototype.triggerHealthChecks as Mock
      ).mockRejectedValue(new Error("Collector failed"));

      const response = await supertest(app).post(
        "/v1/micro-services/ms-auth/check",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });

  describe("GET /v1/micro-services/:name/history", () => {
    it("should return 200 with service health history summary", async () => {
      const mockSummary = {
        serviceName: "ms-auth",
        currentStatus: "UP",
        uptime24hPercentage: 100,
        uptime30dPercentage: 99.5,
        averageResponseTimeMs: 15,
        history: [],
      };
      const expectedResponse = new ResponseModel(
        "getMicroServiceHealthHistory",
      ).withResponse(mockSummary);
      (
        MicroServiceQueryUseCase.prototype.getHealthHistory as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/history?days=30",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual(mockSummary);
    });

    it("should return 500 when getHealthHistory throws an error", async () => {
      (
        MicroServiceQueryUseCase.prototype.getHealthHistory as Mock
      ).mockRejectedValue(new Error("Telemetry DB unavailable"));

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/history",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });

    it("reads 30 days when none is asked (MET-16)", async () => {
      (
        MicroServiceQueryUseCase.prototype.getHealthHistory as Mock
      ).mockResolvedValue(new ResponseModel("h").withResponse({}));

      await supertest(app).get("/v1/micro-services/ms-auth/history");

      expect(
        MicroServiceQueryUseCase.prototype.getHealthHistory,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { serviceName: "ms-auth", days: 30 },
        }),
      );
    });

    it.each(["0", "31", "abc"])(
      "answers 400 to days=%s without reading anything (MET-16)",
      async (days) => {
        const response = await supertest(app).get(
          `/v1/micro-services/ms-auth/history?days=${days}`,
        );

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(response.body.message).toBe(
          "days is a whole number from 1 to 30.",
        );
        expect(
          MicroServiceQueryUseCase.prototype.getHealthHistory,
        ).not.toHaveBeenCalled();
      },
    );
  });

  describe("actor recorded for microservice actions", () => {
    it.each([
      ["start", "startMicroService"],
      ["restart", "restartMicroService"],
      ["stop", "stopMicroService"],
    ] as const)(
      "passes the caller's identifier, never the e-mail, on %s (ADR-0038)",
      async (path, method) => {
        (
          MicroServiceManagementUseCase.prototype[method] as Mock
        ).mockResolvedValue(new ResponseModel(method).withResponse(null));

        await supertest(app)
          .put(`/v1/micro-services/ms-123/${path}`)
          .set("x-test-user-email", "operator@example.com")
          .set("x-test-user-id", "user-42");

        expect(
          MicroServiceManagementUseCase.prototype[method],
        ).toHaveBeenLastCalledWith(expect.anything(), "user-42");
      },
    );

    it("passes the caller's identifier on a configuration update", async () => {
      (
        MicroServiceManagementUseCase.prototype.updateConfiguration as Mock
      ).mockResolvedValue(new ResponseModel("update").withResponse(null));

      await supertest(app)
        .put("/v1/micro-services/ms-auth/configurations/SMTP_HOST")
        .set("x-test-user-email", "operator@example.com")
        .set("x-test-user-id", "user-42")
        .send({ value: "smtp.example.org" });

      expect(
        MicroServiceManagementUseCase.prototype.updateConfiguration,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ operatorId: "user-42" }),
        }),
      );
    });

    it("answers 500 without a signed-in user: the route is wired wrong", async () => {
      const response = await supertest(app)
        .put("/v1/micro-services/ms-123/start")
        .set("x-test-no-user", "1");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(
        MicroServiceManagementUseCase.prototype.startMicroService,
      ).not.toHaveBeenCalled();
    });
  });

  describe("PUT /v1/micro-services/:microserviceId/start", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "startMicroService",
      ).withResponse(null);
      (
        MicroServiceManagementUseCase.prototype.startMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/start",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        MicroServiceManagementUseCase.prototype.startMicroService,
      ).toHaveBeenCalledTimes(1);
      expect(
        MicroServiceManagementUseCase.prototype.startMicroService,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "startMicroService" }),
        DEFAULT_OPERATOR,
      );
    });

    it("should return error status code when start fails", async () => {
      const expectedResponse = new ResponseModel("startMicroService").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Start failed",
      );
      (
        MicroServiceManagementUseCase.prototype.startMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/start",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when start throws an exception", async () => {
      (
        MicroServiceManagementUseCase.prototype.startMicroService as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/start",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "startMicroService" }),
      );
    });
  });

  describe("PUT /v1/micro-services/:microserviceId/restart", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "restartMicroService",
      ).withResponse(null);
      (
        MicroServiceManagementUseCase.prototype.restartMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/restart",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        MicroServiceManagementUseCase.prototype.restartMicroService,
      ).toHaveBeenCalledTimes(1);
      expect(
        MicroServiceManagementUseCase.prototype.restartMicroService,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "restartMicroService" }),
        DEFAULT_OPERATOR,
      );
    });

    it("should return error status code when restart fails", async () => {
      const expectedResponse = new ResponseModel(
        "restartMicroService",
      ).withError(DomainErrorCodes.INVALID_INPUT, "Restart failed");
      (
        MicroServiceManagementUseCase.prototype.restartMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/restart",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when restart throws an exception", async () => {
      (
        MicroServiceManagementUseCase.prototype.restartMicroService as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/restart",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "restartMicroService" }),
      );
    });
  });

  // FEA-12: the screen follows a start or restart on the server's clock
  describe.each([
    ["start", "startMicroService"],
    ["restart", "restartMicroService"],
  ] as const)("time of a %s, on the server's clock", (action, method) => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("answers the time the action ended", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-04T10:00:00.000Z"));
      (
        MicroServiceManagementUseCase.prototype[method] as Mock
      ).mockImplementation(async () => {
        // The time is read once the action is over, not when it was asked
        vi.setSystemTime(new Date("2026-12-04T10:00:07.000Z"));
        return new ResponseModel(method).withResponse(null);
      });

      const response = await supertest(app)
        .put(`/v1/micro-services/ms-123/${action}`)
        .expect(HttpStatusCodes.OK);

      expect(response.body).toEqual({
        transactionId: method,
        data: { actedAt: "2026-12-04T10:00:07.000Z" },
      });
    });

    it("answers no time for an action refused", async () => {
      (
        MicroServiceManagementUseCase.prototype[method] as Mock
      ).mockResolvedValue(
        new ResponseModel(method).withError(
          DomainErrorCodes.INVALID_INPUT,
          "The service is not running.",
        ),
      );

      const response = await supertest(app)
        .put(`/v1/micro-services/ms-123/${action}`)
        .expect(HttpStatusCodes.BAD_REQUEST);

      expect(response.body).toEqual({
        transactionId: method,
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: "The service is not running.",
      });
    });
  });

  describe("PUT /v1/micro-services/:microserviceId/stop", () => {
    it("should return 200 on success", async () => {
      const expectedResponse = new ResponseModel(
        "stopMicroService",
      ).withResponse(null);
      (
        MicroServiceManagementUseCase.prototype.stopMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/stop",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        MicroServiceManagementUseCase.prototype.stopMicroService,
      ).toHaveBeenCalledTimes(1);
      expect(
        MicroServiceManagementUseCase.prototype.stopMicroService,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ transactionId: "stopMicroService" }),
        DEFAULT_OPERATOR,
      );
    });

    it("should return error status code when stop fails", async () => {
      const expectedResponse = new ResponseModel("stopMicroService").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Stop failed",
      );
      (
        MicroServiceManagementUseCase.prototype.stopMicroService as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/stop",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 500 when stop throws an exception", async () => {
      (
        MicroServiceManagementUseCase.prototype.stopMicroService as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).put(
        "/v1/micro-services/ms-123/stop",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "stopMicroService" }),
      );
    });
  });

  describe("GET /v1/micro-services/:microserviceId/logs/watch", () => {
    it("should stream logs chunked on success", async () => {
      const mockStream = new Readable({
        read() {
          this.push("log chunk 1\n");
          this.push("log chunk 2\n");
          this.push(null);
        },
      });

      const expectedResponse = new ResponseModel<Readable>(
        "watchMicroServiceLogs",
      ).withResponse(mockStream);
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .get("/v1/micro-services/ms-123/logs/watch")
        .buffer(true);

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.headers["transfer-encoding"]).toBe("chunked");
      expect(response.headers["content-type"]).toBe("application/octet-stream");
      const logContent = (response.body as Buffer).toString("utf8");
      expect(logContent).toContain("log chunk 1");
      expect(logContent).toContain("log chunk 2");
    });

    it("destroys the Docker stream when the client goes (MET-08)", async () => {
      const follow = new PassThrough();
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockResolvedValue(
        new ResponseModel<Readable>("watchMicroServiceLogs").withResponse(
          follow,
        ),
      );
      const server = app.listen(0);
      await new Promise((resolve) => {
        server.once("listening", resolve);
      });
      const { port } = server.address() as AddressInfo;

      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          `http://127.0.0.1:${port}/v1/micro-services/ms-123/logs/watch`,
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
            follow.write("first line\n");
          },
        );
        req.on("error", (error) => {
          if (!req.destroyed) reject(error);
        });
        req.end();
      });

      await vi.waitFor(() => expect(follow.destroyed).toBe(true));
      await new Promise((resolve) => {
        server.close(resolve);
      });
    });

    it("should return error code when use case watchMicroServiceLogs returns error code", async () => {
      const expectedResponse = new ResponseModel<Readable>(
        "watchMicroServiceLogs",
      ).withError(DomainErrorCodes.INVALID_INPUT, "Failed to watch logs");
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/ms-123/logs/watch",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it("should return 404 when no logs stream is returned", async () => {
      const expectedResponse = new ResponseModel<Readable>(
        "watchMicroServiceLogs",
      ).withResponse(null);
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/ms-123/logs/watch",
      );

      expect(response.status).toBe(HttpStatusCodes.NOT_FOUND);
    });

    it("should handle error event in the stream and end request", async () => {
      const mockStream = new Readable({
        read() {
          this.emit("error", new Error("Stream error"));
        },
      });

      const expectedResponse = new ResponseModel<Readable>(
        "watchMicroServiceLogs",
      ).withResponse(mockStream);
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .get("/v1/micro-services/ms-123/logs/watch")
        .buffer(true);

      expect(response.status).toBe(HttpStatusCodes.OK);
    });

    it("should return 500 when logs watch throws an exception", async () => {
      (
        MicroServiceQueryUseCase.prototype.watchMicroServiceLogs as Mock
      ).mockRejectedValue(new Error("Unexpected error"));

      const response = await supertest(app).get(
        "/v1/micro-services/ms-123/logs/watch",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toEqual(
        expect.objectContaining({ transactionId: "watchMicroServiceLogs" }),
      );
    });
  });

  describe("GET /v1/micro-services/:name/audit-logs", () => {
    it("should return 200 with audit logs", async () => {
      const mockLogs = [
        {
          serviceName: "ms-auth",
          action: "RESTART",
          performedBy: "admin",
          timestamp: new Date().toISOString(),
        },
      ];
      const expectedResponse = new ResponseModel(
        "queryMicroServiceAuditLogs",
      ).withResponse(mockLogs);

      (
        MicroServiceQueryUseCase.prototype.queryAuditLogs as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/audit-logs?limit=20",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual(mockLogs);
    });

    it("should return 500 when queryAuditLogs throws an unexpected error", async () => {
      (
        MicroServiceQueryUseCase.prototype.queryAuditLogs as Mock
      ).mockRejectedValue(new Error("Database crash"));

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/audit-logs",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });

    it.each(["0", "201", "1.5"])(
      "answers 400 to limit=%s without reading anything (MET-16)",
      async (limit) => {
        const response = await supertest(app).get(
          `/v1/micro-services/ms-auth/audit-logs?limit=${limit}`,
        );

        expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
        expect(response.body.message).toBe(
          "limit is a whole number from 1 to 200.",
        );
        expect(
          MicroServiceQueryUseCase.prototype.queryAuditLogs,
        ).not.toHaveBeenCalled();
      },
    );
  });

  describe("PUT /v1/micro-services/:name/scale", () => {
    it("answers 501 with the reason: scaling is not provided (D3)", async () => {
      (
        MicroServiceManagementUseCase.prototype.scaleMicroService as Mock
      ).mockResolvedValue(
        new ResponseModel("scaleMicroService").withError(
          DomainErrorCodes.NOT_IMPLEMENTED,
          "Scaling is not available: the number of replicas is set in the server's compose file.",
        ),
      );

      const response = await supertest(app)
        .put("/v1/micro-services/ms-auth/scale")
        .send({ replicas: 3 });

      expect(response.status).toBe(HttpStatusCodes.NOT_IMPLEMENTED);
      expect(response.body).toMatchObject({
        errorCode: DomainErrorCodes.NOT_IMPLEMENTED,
        message:
          "Scaling is not available: the number of replicas is set in the server's compose file.",
      });
    });

    it("should return 500 when scaling throws an unexpected error", async () => {
      (
        MicroServiceManagementUseCase.prototype.scaleMicroService as Mock
      ).mockRejectedValue(new Error("Docker daemon down"));

      const response = await supertest(app)
        .put("/v1/micro-services/ms-auth/scale")
        .send({ replicas: 2 });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });

  describe("secret configuration values in responses", () => {
    const secretItem = new MicroServiceConfigItem({
      id: 3,
      serviceName: "ms-auth",
      key: "notification.smtp.password",
      value: "smtp-password-value",
      type: "string",
      isSecret: true,
      isReadOnly: false,
    });

    it("GET configurations never returns a secret value", async () => {
      (
        MicroServiceQueryUseCase.prototype.queryConfigurations as Mock
      ).mockResolvedValue(
        new ResponseModel("queryMicroServiceConfigurations").withResponse([
          secretItem,
        ]),
      );

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/configurations",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.text).not.toContain("smtp-password-value");
      expect(response.body.data[0].value).toBe("********");
    });

    it("PUT configuration never echoes a secret value", async () => {
      (
        MicroServiceManagementUseCase.prototype.updateConfiguration as Mock
      ).mockResolvedValue(
        new ResponseModel("updateMicroServiceConfiguration").withResponse(
          secretItem,
        ),
      );

      const response = await supertest(app)
        .put(
          "/v1/micro-services/ms-auth/configurations/notification.smtp.password",
        )
        .send({ value: "smtp-password-value" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.text).not.toContain("smtp-password-value");
    });
  });

  describe("GET /v1/micro-services/:name/configurations", () => {
    it("should return 200 with configurations list", async () => {
      const mockConfigs = [
        {
          id: 1,
          serviceName: "ms-auth",
          key: "PORT",
          value: "3001",
          type: "number",
        },
      ];
      const expectedResponse = new ResponseModel(
        "queryMicroServiceConfigurations",
      ).withResponse(mockConfigs);
      (
        MicroServiceQueryUseCase.prototype.queryConfigurations as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/configurations",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual(mockConfigs);
    });

    it("should return 400 when serviceName query fails validation", async () => {
      const expectedResponse = new ResponseModel(
        "queryMicroServiceConfigurations",
      ).withError(DomainErrorCodes.INVALID_INPUT, "Service name is required.");
      (
        MicroServiceQueryUseCase.prototype.queryConfigurations as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app).get(
        "/v1/micro-services/unknown/configurations",
      );

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe("Service name is required.");
    });

    it("should return 500 when queryConfigurations throws unexpected error", async () => {
      (
        MicroServiceQueryUseCase.prototype.queryConfigurations as Mock
      ).mockRejectedValue(new Error("Database connection lost"));

      const response = await supertest(app).get(
        "/v1/micro-services/ms-auth/configurations",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });

  describe("PUT /v1/micro-services/:name/configurations/:key", () => {
    it("should return 200 when updating configuration succeeds", async () => {
      const updatedConfig = {
        id: 1,
        serviceName: "ms-auth",
        key: "LOG_LEVEL",
        value: "debug",
        type: "string",
      };
      const expectedResponse = new ResponseModel(
        "updateMicroServiceConfiguration",
      ).withResponse(updatedConfig);
      (
        MicroServiceManagementUseCase.prototype.updateConfiguration as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .put("/v1/micro-services/ms-auth/configurations/LOG_LEVEL")
        .send({ value: "debug" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual(updatedConfig);
    });

    it("should return 400 when update configuration has invalid input", async () => {
      const expectedResponse = new ResponseModel(
        "updateMicroServiceConfiguration",
      ).withError(
        DomainErrorCodes.INVALID_INPUT,
        "Service name, key and value are required.",
      );
      (
        MicroServiceManagementUseCase.prototype.updateConfiguration as Mock
      ).mockResolvedValue(expectedResponse);

      const response = await supertest(app)
        .put("/v1/micro-services/ms-auth/configurations/LOG_LEVEL")
        .send({ value: "" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe(
        "Service name, key and value are required.",
      );
    });

    it("should return 500 when updateConfiguration throws unexpected error", async () => {
      (
        MicroServiceManagementUseCase.prototype.updateConfiguration as Mock
      ).mockRejectedValue(new Error("Write failed"));

      const response = await supertest(app)
        .put("/v1/micro-services/ms-auth/configurations/LOG_LEVEL")
        .send({ value: "debug" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });
});

describe("health checks asked by hand are limited per account (MET-26)", () => {
  it("answers 429 past 30 checks in 10 minutes, the two routes together", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { user?: { id: string } }).user = { id: "operator-1" };
      next();
    });
    const management = new MicroServiceManagementUseCase({
      repositories: mock<MicroServiceRepositories>(),
      logger: mock<ILogger>(),
      configurationRepository: mock<IConfigurationRepository>(),
      configEventPublisher: mock<IConfigEventPublisher>(),
      journal: mock<IActivityJournal>(),
    });
    (
      MicroServiceManagementUseCase.prototype.triggerHealthChecks as Mock
    ).mockResolvedValue(new ResponseModel("triggerMicroServicesHealthCheck"));
    app.use(
      "/v1/micro-services",
      createMicroServicesRouter(
        new MicroServiceQueryUseCase(mock<MicroServiceRepositories>()),
        management,
      ),
    );

    for (let i = 0; i < 15; i++) {
      await supertest(app).post("/v1/micro-services/check").send({});
      await supertest(app).post("/v1/micro-services/svc/check");
    }
    const refused = await supertest(app).post("/v1/micro-services/svc/check");

    expect(refused.status).toBe(HttpStatusCodes.TOO_MANY_REQUESTS);
  });
});
