import { describe, expect, test, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import {
  Configuration,
  ConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type { IConfigEventPublisher } from "#src/Domain/Configuration/Event/IConfigEventPublisher.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { MicroServiceDetailed } from "#src/Domain/MicroService/Entity/MicroServiceDetailed.js";
import type { IMicroServiceConfigRepository } from "#src/Domain/MicroService/Repository/IMicroServiceConfigRepository.js";
import type { IMicroServiceControlRepository } from "#src/Domain/MicroService/Repository/IMicroServiceControlRepository.js";
import type { IMicroServiceRepository } from "#src/Domain/MicroService/Repository/IMicroServiceRepository.js";
import { MicroServiceConfigItem } from "../Entity/MicroServiceConfigItem.js";
import type { ServiceStatus } from "../Entity/MicroServiceHealth.js";
import {
  MicroServiceManagementUseCase,
  SCALING_NOT_AVAILABLE,
} from "./MicroServiceManagementUseCase.js";

const ACTOR = "operator@example.com";

describe("MicroServiceManagementUseCase - Unit Tests", () => {
  let useCase: MicroServiceManagementUseCase;
  let logger: MockProxy<ILogger>;
  let mockMicroServiceRepository: MockProxy<
    IMicroServiceRepository &
      IMicroServiceControlRepository &
      IMicroServiceConfigRepository
  >;
  let configurations: MockProxy<IConfigurationRepository>;
  let configEvents: MockProxy<IConfigEventPublisher>;
  let journal: MockProxy<IActivityJournal>;

  beforeEach(() => {
    logger = mock<ILogger>();
    mockMicroServiceRepository = mock<
      IMicroServiceRepository &
        IMicroServiceControlRepository &
        IMicroServiceConfigRepository
    >();
    configurations = mock<IConfigurationRepository>();
    configEvents = mock<IConfigEventPublisher>();
    journal = mock<IActivityJournal>();
    useCase = new MicroServiceManagementUseCase({
      repositories: {
        services: mockMicroServiceRepository,
        control: mockMicroServiceRepository,
        configuration: mockMicroServiceRepository,
      },
      logger,
      configurationRepository: configurations,
      configEventPublisher: configEvents,
      journal,
    });
  });

  // Actions follow the container state; the health status is kept apart
  const createMockDetailed = (
    name: string,
    containerState: "running" | "exited",
    status: ServiceStatus = containerState === "running" ? "UP" : "DOWN",
  ) => {
    return new MicroServiceDetailed({
      serviceName: name,
      displayName: "Test Service",
      health: {
        status,
        serviceName: name,
        responseTimeMs: 25,
        checkedAt: new Date(),
      },
      replicasCount: 1,
      containers: [
        {
          id: `${name}-1`,
          name,
          state: containerState,
          status: containerState,
          created: new Date(),
          labels: {},
        },
      ],
    });
  };

  describe("activity journal of the container actions", () => {
    test.each([
      ["startMicroService", "micro-service.start", "exited"],
      ["stopMicroService", "micro-service.stop", "running"],
      ["restartMicroService", "micro-service.restart", "running"],
    ] as const)(
      "%s is recorded with its author",
      async (method, action, state) => {
        mockMicroServiceRepository.queryByName.mockResolvedValue(
          new ResponseModel<MicroServiceDetailed>("tx-1").withResponse(
            createMockDetailed("ms-1", state),
          ),
        );
        mockMicroServiceRepository[method].mockResolvedValue(
          new ResponseModel<void>("tx-1"),
        );

        await useCase[method](new RequestModel<string>("tx-1", "ms-1"), ACTOR);

        expect(journal.record).toHaveBeenCalledWith(
          expect.objectContaining({
            actorId: ACTOR,
            action,
            entityType: "micro-service",
            entityId: "ms-1",
            outcome: "success",
          }),
        );
      },
    );

    test("a refused action is recorded as failed", async () => {
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-1").withResponse(
          createMockDetailed("ms-1", "exited"),
        ),
      );

      await useCase.restartMicroService(
        new RequestModel<string>("tx-1", "ms-1"),
        ACTOR,
      );

      expect(journal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "micro-service.restart",
          outcome: "failed",
          errorCode: String(DomainErrorCodes.INVALID_INPUT),
        }),
      );
      expect(
        mockMicroServiceRepository.restartMicroService,
      ).not.toHaveBeenCalled();
    });
  });

  describe("startMicroService", () => {
    test("should return BAD_REQUEST if microservice id is missing", async () => {
      const req = new RequestModel<string>("tx-1", undefined);
      const res = await useCase.startMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("MicroService Id is required.");
      expect(
        mockMicroServiceRepository.startMicroService,
      ).not.toHaveBeenCalled();
    });

    test("should return error if queryByName returns error", async () => {
      const mockQueryResponse = new ResponseModel<MicroServiceDetailed>(
        "tx-1",
      ).withError(DomainErrorCodes.ENTITY_NOT_FOUND, "Service not found");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        mockQueryResponse,
      );

      const req = new RequestModel<string>("tx-1", "ms-1");
      const res = await useCase.startMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(res.message).toBe("Service not found");
    });

    test("should start microservice when state is DOWN/exited", async () => {
      const mockService = createMockDetailed("ms-1", "exited");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-1").withResponse(
          mockService,
        ),
      );
      mockMicroServiceRepository.startMicroService.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel<string>("tx-1", "ms-1");
      const res = await useCase.startMicroService(req, ACTOR);

      expect(res.errorCode).toBeUndefined();
      expect(mockMicroServiceRepository.startMicroService).toHaveBeenCalledWith(
        req,
        ACTOR,
      );
    });

    test("should reject start if service is already UP", async () => {
      const mockService = createMockDetailed("ms-1", "running");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-1").withResponse(
          mockService,
        ),
      );

      const req = new RequestModel<string>("tx-1", "ms-1");
      const res = await useCase.startMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("MicroService is not in exited state.");
    });
  });

  describe("stopMicroService", () => {
    test("should reject when microservice id is missing", async () => {
      const req = new RequestModel<string>("tx-stop", undefined);
      const res = await useCase.stopMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("MicroService Id is required.");
    });

    test("should forward error when queryByName fails", async () => {
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-stop").withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Not found",
        ),
      );

      const req = new RequestModel<string>("tx-stop", "ms-1");
      const res = await useCase.stopMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });

    test("should reject stop if service is not running", async () => {
      const mockService = createMockDetailed("ms-1", "exited");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-stop").withResponse(
          mockService,
        ),
      );

      const req = new RequestModel<string>("tx-stop", "ms-1");
      const res = await useCase.stopMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("MicroService is not in running state.");
    });

    test("should stop service when currently running", async () => {
      const mockService = createMockDetailed("ms-1", "running");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-stop").withResponse(
          mockService,
        ),
      );
      mockMicroServiceRepository.stopMicroService.mockResolvedValue(
        new ResponseModel<void>("tx-stop"),
      );

      const req = new RequestModel<string>("tx-stop", "ms-1");
      const res = await useCase.stopMicroService(req, ACTOR);

      expect(res.errorCode).toBeUndefined();
      expect(mockMicroServiceRepository.stopMicroService).toHaveBeenCalledWith(
        req,
        ACTOR,
      );
    });
  });

  describe("restartMicroService", () => {
    test("should reject when microservice id is missing", async () => {
      const req = new RequestModel<string>("tx-restart", undefined);
      const res = await useCase.restartMicroService(req, ACTOR);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("MicroService Id is required.");
    });

    test("should restart service when currently running", async () => {
      const mockService = createMockDetailed("ms-1", "running");
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx-restart").withResponse(
          mockService,
        ),
      );
      mockMicroServiceRepository.restartMicroService.mockResolvedValue(
        new ResponseModel<void>("tx-restart"),
      );

      const req = new RequestModel<string>("tx-restart", "ms-1");
      const res = await useCase.restartMicroService(req, ACTOR);

      expect(res.errorCode).toBeUndefined();
      expect(
        mockMicroServiceRepository.restartMicroService,
      ).toHaveBeenCalledWith(req, ACTOR);
    });
  });

  describe("actions follow the container, not the health check", () => {
    const answer = (service: MicroServiceDetailed) =>
      mockMicroServiceRepository.queryByName.mockResolvedValue(
        new ResponseModel<MicroServiceDetailed>("tx").withResponse(service),
      );

    test.each(["NO_DATA", "DOWN"] as const)(
      "restarts and stops a running service whose status is %s",
      async (status) => {
        answer(createMockDetailed("ms-1", "running", status));
        mockMicroServiceRepository.restartMicroService.mockResolvedValue(
          new ResponseModel<void>("tx"),
        );
        mockMicroServiceRepository.stopMicroService.mockResolvedValue(
          new ResponseModel<void>("tx"),
        );
        const req = new RequestModel<string>("tx", "ms-1");

        expect((await useCase.restartMicroService(req, ACTOR)).errorCode).toBe(
          undefined,
        );
        expect((await useCase.stopMicroService(req, ACTOR)).errorCode).toBe(
          undefined,
        );
        expect((await useCase.startMicroService(req, ACTOR)).message).toBe(
          "MicroService is not in exited state.",
        );
      },
    );

    test("starts a stopped service even if its last check was UP", async () => {
      answer(createMockDetailed("ms-1", "exited", "UP"));
      mockMicroServiceRepository.startMicroService.mockResolvedValue(
        new ResponseModel<void>("tx"),
      );
      const req = new RequestModel<string>("tx", "ms-1");

      expect((await useCase.startMicroService(req, ACTOR)).errorCode).toBe(
        undefined,
      );
      expect((await useCase.restartMicroService(req, ACTOR)).message).toBe(
        "MicroService is not in running state.",
      );
    });
  });

  describe("scaleMicroService", () => {
    test("refuses scaling as not implemented, without any write", async () => {
      const res = await useCase.scaleMicroService(
        new RequestModel("tx-scale", { serviceName: "ms_lang" }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.NOT_IMPLEMENTED);
      expect(res.message).toBe(SCALING_NOT_AVAILABLE);
      expect(SCALING_NOT_AVAILABLE).toBe(
        "Scaling is not available: the number of replicas is set in the server's compose file.",
      );
    });
  });

  describe("updateConfiguration", () => {
    beforeEach(() => {
      mockMicroServiceRepository.discoverServiceDefinitions.mockResolvedValue([
        {
          name: "ms-1",
          displayName: "MS 1",
          containerNamePattern: "ms-1",
          defaultPort: 3000,
          targetUrl: "http://ms-1:3000/health",
        },
      ]);
    });

    test("refuses an unknown service without calling the configuration repository", async () => {
      const req = new RequestModel("tx-cfg", {
        serviceName: "unknown_service",
        key: "monitoring.health_check_interval_seconds",
        value: "120",
        operatorId: "op-1",
      });

      const res = await useCase.updateConfiguration(req);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(
        mockMicroServiceRepository.updateConfiguration,
      ).not.toHaveBeenCalled();
      expect(configEvents.publishConfigUpdated).not.toHaveBeenCalled();
    });

    test("should validate required configuration fields", async () => {
      const req = new RequestModel<{
        serviceName: string;
        key: string;
        value: string;
        operatorId: string;
      }>("tx-cfg", {
        serviceName: "",
        key: "",
        value: "val",
        operatorId: "op-1",
      });

      const res = await useCase.updateConfiguration(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Service name, key and value are required.");
    });

    test("should delegate configuration update to repository", async () => {
      configurations.queryByKey.mockResolvedValue(
        new ResponseModel<Configuration>("tx-cfg"),
      );
      const configItem = new MicroServiceConfigItem({
        id: 1,
        serviceName: "ms-1",
        key: "LOG_LEVEL",
        value: "debug",
        type: "string",
        isSecret: false,
        isReadOnly: false,
      });
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg").withResponse(
          configItem,
        ),
      );

      const req = new RequestModel("tx-cfg", {
        serviceName: "ms-1",
        key: "LOG_LEVEL",
        value: "debug",
        operatorId: "op-1",
      });

      const res = await useCase.updateConfiguration(req);
      expect(res.errorCode).toBeUndefined();
      expect(res.data).toEqual(configItem);
    });

    const updateRequest = () =>
      new RequestModel("tx-cfg", {
        serviceName: "ms-1",
        key: "monitoring.health_check_interval_seconds",
        value: "120",
        operatorId: "op-1",
      });

    const KEY = "monitoring.health_check_interval_seconds";
    const storedWith = (value: number) =>
      new ResponseModel<Configuration>("tx-cfg").withResponse(
        Configuration.builder()
          .setKey(new ConfigurationKey(KEY))
          .setValue(value)
          .setType("number")
          .setTargetServices(["ms-1"])
          .build(),
      );

    test("publishes config.updated with the stored configuration", async () => {
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg"),
      );
      const after = storedWith(120);
      configurations.queryByKey
        .mockResolvedValueOnce(storedWith(60))
        .mockResolvedValueOnce(after);

      await useCase.updateConfiguration(updateRequest());

      expect(configurations.queryByKey).toHaveBeenCalledWith(
        expect.objectContaining({ data: KEY }),
      );
      expect(configEvents.publishConfigUpdated).toHaveBeenCalledWith(
        after.data,
      );
    });

    test("records the change in the activity journal", async () => {
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg"),
      );
      configurations.queryByKey
        .mockResolvedValueOnce(storedWith(60))
        .mockResolvedValueOnce(storedWith(120));

      await useCase.updateConfiguration(updateRequest());

      expect(journal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "op-1",
          action: "configuration.update",
          entityType: "configuration",
          entityId: KEY,
          outcome: "success",
          before: { value: 60 },
          after: { value: 120 },
        }),
      );
    });

    test("records a created key with no previous value", async () => {
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg"),
      );
      configurations.queryByKey
        .mockResolvedValueOnce(
          new ResponseModel<Configuration>("tx-cfg").withError(
            DomainErrorCodes.ENTITY_NOT_FOUND,
            "Configuration not found",
          ),
        )
        .mockResolvedValueOnce(storedWith(120));

      await useCase.updateConfiguration(updateRequest());

      expect(journal.record).toHaveBeenCalledWith(
        expect.objectContaining({ before: null, after: { value: 120 } }),
      );
    });

    test("records only the masked value of a secret", async () => {
      const secretKey = "notification.smtp.password";
      const secret = (value: string) =>
        new ResponseModel<Configuration>("tx-cfg").withResponse(
          Configuration.builder()
            .setKey(new ConfigurationKey(secretKey))
            .setValue(value)
            .setIsSecret(true)
            .setTargetServices(["ms-1"])
            .build(),
        );
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg"),
      );
      configurations.queryByKey
        .mockResolvedValueOnce(secret("old-password"))
        .mockResolvedValueOnce(secret("new-password"));

      await useCase.updateConfiguration(
        new RequestModel("tx-cfg", {
          serviceName: "ms-1",
          key: secretKey,
          value: "new-password",
          operatorId: "op-1",
        }),
      );

      const recorded = JSON.stringify(journal.record.mock.calls);
      expect(recorded).not.toContain("old-password");
      expect(recorded).not.toContain("new-password");
      expect(journal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          before: { value: "********" },
          after: { value: "********" },
        }),
      );
    });

    test("publishes nothing and records the refusal when the update is refused", async () => {
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg").withError(
          DomainErrorCodes.INVALID_INPUT,
          `Value for key '${KEY}' must be a number.`,
        ),
      );
      configurations.queryByKey.mockResolvedValue(storedWith(60));

      const res = await useCase.updateConfiguration(updateRequest());

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(configurations.queryByKey).toHaveBeenCalledTimes(1);
      expect(configEvents.publishConfigUpdated).not.toHaveBeenCalled();
      expect(journal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: "failed",
          errorCode: String(DomainErrorCodes.INVALID_INPUT),
          before: null,
          after: null,
        }),
      );
    });

    test("keeps the update and logs a warning when the key cannot be read back", async () => {
      mockMicroServiceRepository.updateConfiguration.mockResolvedValue(
        new ResponseModel<MicroServiceConfigItem>("tx-cfg"),
      );
      configurations.queryByKey.mockResolvedValue(
        new ResponseModel<Configuration>("tx-cfg").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Database unavailable",
        ),
      );

      const res = await useCase.updateConfiguration(updateRequest());

      expect(res.errorCode).toBeUndefined();
      expect(configEvents.publishConfigUpdated).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("monitoring.health_check_interval_seconds"),
      );
    });
  });

  describe("triggerHealthChecks", () => {
    test("should successfully trigger health checks without service name", async () => {
      mockMicroServiceRepository.triggerHealthChecks = vi
        .fn()
        .mockResolvedValue(undefined);

      const req = new RequestModel<{ serviceName?: string }>("tx-hc", {});
      const res = await useCase.triggerHealthChecks(req);

      expect(res.errorCode).toBeUndefined();
      expect(
        mockMicroServiceRepository.triggerHealthChecks,
      ).toHaveBeenCalledWith(undefined);
    });

    test("should handle repository exceptions and return SYSTEM_ERROR", async () => {
      mockMicroServiceRepository.triggerHealthChecks = vi
        .fn()
        .mockRejectedValue(new Error("Ping failure"));

      const req = new RequestModel<{ serviceName?: string }>("tx-hc", {
        serviceName: "ms-1",
      });
      const res = await useCase.triggerHealthChecks(req);

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(res.message).toContain("Failed to trigger health checks");
    });
  });
});
