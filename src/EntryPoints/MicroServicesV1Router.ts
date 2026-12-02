import { hasPermissions } from "@variamosple/variamos-security";
import { type Request, type RequestHandler, Router } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { MicroServiceFilter } from "#src/Domain/MicroService/Entity/MicroServiceFilter.js";
import type { MicroServiceManagementUseCase } from "#src/Domain/MicroService/UseCase/MicroServiceManagementUseCase.js";
import type { MicroServiceQueryUseCase } from "#src/Domain/MicroService/UseCase/MicroServiceQueryUseCase.js";
import {
  microServiceCheckBody,
  microServiceConfigurationBody,
} from "./adminRequestBodies.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import {
  pageOf,
  sendInvalidPage,
  sendInvalidQuery,
  wholeNumber,
} from "./pagination.js";
import { queryText } from "./queryText.js";
import { checkedBody, validBody } from "./requestBody.js";

export const MICRO_SERVICES_V1_ROUTE = "/v1/micro-services";

// Rows of a page when the query string names no size (INF-01)
const MICRO_SERVICES_PAGE_SIZE = 50;

// Health history: days read back, by default and at most (MET-16)
const HISTORY_DAYS = 30;

// Audit lines of a service: by default and at most (MET-16)
const AUDIT_LINES = 50;
const MAX_AUDIT_LINES = 200;

/**
 * Actor recorded in the audit log for an action: the caller's e-mail, as for
 * configuration updates, otherwise their identifier.
 */
function actorOf(req: Request): string {
  const user = req.user;
  return user?.email || user?.id || "unknown";
}

const queryMicroService =
  (microServiceQueryUseCase: MicroServiceQueryUseCase): RequestHandler =>
  async (req, res) => {
    const transactionId = "queryMicroService";
    const { name = null } = req.query;
    const page = pageOf(req.query, MICRO_SERVICES_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, transactionId);

    try {
      const filter: MicroServiceFilter = MicroServiceFilter.builder()
        .setName(queryText(name) || "")
        .setPageNumber(page.pageNumber)
        .setPageSize(page.pageSize)
        .build();

      const request = new RequestModel<MicroServiceFilter>(
        transactionId,
        filter,
      );
      const response =
        await microServiceQueryUseCase.queryMicroServices(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const triggerMicroServicesHealthCheck =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler =>
  async (req, res) => {
    const transactionId = "triggerMicroServicesHealthCheck";
    const { serviceName } = checkedBody(microServiceCheckBody, req);

    try {
      const request = new RequestModel<{ serviceName?: string }>(
        transactionId,
        { serviceName },
      );
      const response =
        await microServiceManagementUseCase.triggerHealthChecks(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const triggerMicroServiceHealthCheck =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ name: string }> =>
  async (req: Request<{ name: string }>, res) => {
    const transactionId = "triggerMicroServiceHealthCheck";
    const { name } = req.params;

    try {
      const request = new RequestModel<{ serviceName?: string }>(
        transactionId,
        { serviceName: name },
      );
      const response =
        await microServiceManagementUseCase.triggerHealthChecks(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const getMicroServiceHealthHistory =
  (
    microServiceQueryUseCase: MicroServiceQueryUseCase,
  ): RequestHandler<{ name: string }> =>
  async (req: Request<{ name: string }>, res) => {
    const transactionId = "getMicroServiceHealthHistory";
    const { name } = req.params;
    const days = wholeNumber(req.query.days, HISTORY_DAYS, HISTORY_DAYS);
    if (days === null) {
      return sendInvalidQuery(
        res,
        transactionId,
        `days is a whole number from 1 to ${HISTORY_DAYS}.`,
      );
    }

    try {
      const request = new RequestModel<{
        serviceName: string;
        days?: number;
      }>(transactionId, { serviceName: name, days });
      const response = await microServiceQueryUseCase.getHealthHistory(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryMicroServiceConfigurations =
  (
    microServiceQueryUseCase: MicroServiceQueryUseCase,
  ): RequestHandler<{ name: string }> =>
  async (req: Request<{ name: string }>, res) => {
    const transactionId = "queryMicroServiceConfigurations";
    const { name } = req.params;

    try {
      const request = new RequestModel<string>(transactionId, name);
      const response =
        await microServiceQueryUseCase.queryConfigurations(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const updateMicroServiceConfiguration =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ name: string; key: string }> =>
  async (req: Request<{ name: string; key: string }>, res) => {
    const transactionId = "updateMicroServiceConfiguration";
    const { name, key } = req.params;
    const { value } = checkedBody(microServiceConfigurationBody, req);
    const operatorId = actorOf(req);

    try {
      const request = new RequestModel<{
        serviceName: string;
        key: string;
        value: string | undefined;
        operatorId: string;
      }>(transactionId, {
        serviceName: name,
        key,
        value,
        operatorId,
      });

      const response =
        await microServiceManagementUseCase.updateConfiguration(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryMicroServiceAuditLogs =
  (
    microServiceQueryUseCase: MicroServiceQueryUseCase,
  ): RequestHandler<{ name: string }> =>
  async (req: Request<{ name: string }>, res) => {
    const transactionId = "queryMicroServiceAuditLogs";
    const { name } = req.params;
    const limit = wholeNumber(req.query.limit, AUDIT_LINES, MAX_AUDIT_LINES);
    if (limit === null) {
      return sendInvalidQuery(
        res,
        transactionId,
        `limit is a whole number from 1 to ${MAX_AUDIT_LINES}.`,
      );
    }

    try {
      const request = new RequestModel<{
        serviceName: string;
        limit?: number;
      }>(transactionId, { serviceName: name, limit });
      const response = await microServiceQueryUseCase.queryAuditLogs(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const scaleMicroService =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ name: string }> =>
  async (req: Request<{ name: string }>, res) => {
    const transactionId = "scaleMicroService";
    const { name } = req.params;

    // Scaling is refused: the body, a number of replicas, is not read
    try {
      const request = new RequestModel<{ serviceName: string }>(transactionId, {
        serviceName: name,
      });
      const response =
        await microServiceManagementUseCase.scaleMicroService(request);

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const startMicroService =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ microserviceId: string }> =>
  async (req: Request<{ microserviceId: string }>, res) => {
    const transactionId = "startMicroService";
    const { microserviceId } = req.params;

    try {
      const request = new RequestModel<string>(transactionId, microserviceId);
      const response = await microServiceManagementUseCase.startMicroService(
        request,
        actorOf(req),
      );

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const restartMicroService =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ microserviceId: string }> =>
  async (req: Request<{ microserviceId: string }>, res) => {
    const transactionId = "restartMicroService";
    const { microserviceId } = req.params;

    try {
      const request = new RequestModel<string>(transactionId, microserviceId);
      const response = await microServiceManagementUseCase.restartMicroService(
        request,
        actorOf(req),
      );

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const stopMicroService =
  (
    microServiceManagementUseCase: MicroServiceManagementUseCase,
  ): RequestHandler<{ microserviceId: string }> =>
  async (req: Request<{ microserviceId: string }>, res) => {
    const transactionId = "stopMicroService";
    const { microserviceId } = req.params;

    try {
      const request = new RequestModel<string>(transactionId, microserviceId);
      const response = await microServiceManagementUseCase.stopMicroService(
        request,
        actorOf(req),
      );

      const status = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(status).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const watchMicroServiceLogs =
  (
    microServiceQueryUseCase: MicroServiceQueryUseCase,
  ): RequestHandler<{ microserviceId: string }> =>
  async (req: Request<{ microserviceId: string }>, res) => {
    const transactionId = "watchMicroServiceLogs";
    const { microserviceId } = req.params;

    try {
      const request = new RequestModel<string>(transactionId, microserviceId);

      const response =
        await microServiceQueryUseCase.watchMicroServiceLogs(request);

      if (response.errorCode) {
        res
          .status(mapDomainErrorToHttpStatus(response.errorCode))
          .json(response);
        return;
      }

      if (!response.data) {
        res
          .status(HttpStatusCodes.NOT_FOUND)
          .json(
            response.withError(
              DomainErrorCodes.ENTITY_NOT_FOUND,
              `No Logs found for microservice with id: ${microserviceId}`,
            ),
          );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Transfer-Encoding": "chunked",
      });
      res.flushHeaders();

      const stream = response.data;

      stream.on("data", (chunk: Buffer | string) => {
        res.write(chunk.toString("utf8"));
      });

      stream.on("end", () => {
        res.end();
      });

      stream.on("error", (error) => {
        logger.err(error);
        res.end();
      });
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

export function createMicroServicesRouter(
  microServiceQueryUseCase: MicroServiceQueryUseCase,
  microServiceManagementUseCase: MicroServiceManagementUseCase,
): Router {
  const microServicesV1Router = Router();

  // GET /v1/micro-services (Enriched list)
  microServicesV1Router.get(
    "/",
    hasPermissions(["micro-services::query"]),
    queryMicroService(microServiceQueryUseCase),
  );

  // POST /v1/micro-services/check (Trigger on-demand manual health check)
  microServicesV1Router.post(
    "/check",
    hasPermissions(["micro-services::query"]),
    validBody(microServiceCheckBody, "triggerMicroServicesHealthCheck"),
    triggerMicroServicesHealthCheck(microServiceManagementUseCase),
  );

  // POST /v1/micro-services/:name/check
  microServicesV1Router.post(
    "/:name/check",
    hasPermissions(["micro-services::query"]),
    triggerMicroServiceHealthCheck(microServiceManagementUseCase),
  );

  // GET /v1/micro-services/:name/history (Uptime bars 30d/24h)
  microServicesV1Router.get(
    "/:name/history",
    hasPermissions(["micro-services::query"]),
    getMicroServiceHealthHistory(microServiceQueryUseCase),
  );

  // GET /v1/micro-services/:name/configurations
  microServicesV1Router.get(
    "/:name/configurations",
    hasPermissions(["micro-services::query"]),
    queryMicroServiceConfigurations(microServiceQueryUseCase),
  );

  // PUT /v1/micro-services/:name/configurations/:key
  microServicesV1Router.put(
    "/:name/configurations/:key",
    hasPermissions(["micro-services::update"]),
    validBody(microServiceConfigurationBody, "updateMicroServiceConfiguration"),
    updateMicroServiceConfiguration(microServiceManagementUseCase),
  );

  // GET /v1/micro-services/:name/audit-logs
  microServicesV1Router.get(
    "/:name/audit-logs",
    hasPermissions(["micro-services::query"]),
    queryMicroServiceAuditLogs(microServiceQueryUseCase),
  );

  // PUT /v1/micro-services/:name/scale
  microServicesV1Router.put(
    "/:name/scale",
    hasPermissions(["micro-services::update"]),
    scaleMicroService(microServiceManagementUseCase),
  );

  // PUT /v1/micro-services/:microserviceId/start
  microServicesV1Router.put(
    "/:microserviceId/start",
    hasPermissions(["micro-services::update"]),
    startMicroService(microServiceManagementUseCase),
  );

  // PUT /v1/micro-services/:microserviceId/restart
  microServicesV1Router.put(
    "/:microserviceId/restart",
    hasPermissions(["micro-services::update"]),
    restartMicroService(microServiceManagementUseCase),
  );

  // PUT /v1/micro-services/:microserviceId/stop
  microServicesV1Router.put(
    "/:microserviceId/stop",
    hasPermissions(["micro-services::update"]),
    stopMicroService(microServiceManagementUseCase),
  );

  // GET /v1/micro-services/:microserviceId/logs/watch
  microServicesV1Router.get(
    "/:microserviceId/logs/watch",
    hasPermissions(["micro-services::query"]),
    watchMicroServiceLogs(microServiceQueryUseCase),
  );

  return microServicesV1Router;
}
