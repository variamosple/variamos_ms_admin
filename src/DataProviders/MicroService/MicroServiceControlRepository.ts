import Docker from "dockerode";
import logger from "#src/common/logger.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { MicroServiceAuditEntry } from "#src/Domain/MicroService/Entity/MicroServiceAuditEntry.js";
import type { MicroServiceHealthInfo } from "#src/Domain/MicroService/Entity/MicroServiceHealth.js";
import type { IMicroServiceControlRepository } from "#src/Domain/MicroService/Repository/IMicroServiceControlRepository.js";
import { ConfigurationModel } from "../Configuration/Configuration.js";
import { logRepositoryError } from "../logRepositoryError.js";
import { UserModel } from "../User/User.js";
import { isMonitoredContainer } from "./dockerContainers.js";
import { MicroServiceAuditLogModel } from "./MicroServiceAuditLogModel.js";

// The identifier of an account; an older row may hold an e-mail instead
const ACCOUNT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The names of the accounts that acted, by identifier, so that the screen
 * shows a name rather than an identifier (EV-162). A value that is not an
 * identifier is not looked up: the column would refuse it.
 */
async function accountNames(
  performers: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(performers.filter((p) => ACCOUNT_ID.test(p)))];
  if (ids.length === 0) return new Map();
  const accounts = await UserModel.findAll({
    where: { id: ids },
    attributes: ["id", "name"],
  });
  return new Map(
    accounts.flatMap((a) => (a.id ? [[a.id, a.name] as const] : [])),
  );
}

/** Actions on the service containers, their logs, and the audit log of the actions. */
export class MicroServiceControlRepositoryImpl
  implements IMicroServiceControlRepository
{
  private dockerConnection: Docker;
  // Separate client without idle request timeout for long-lived follow streams.
  private dockerStreamConnection: Docker;
  private healthCollector?: {
    triggerHealthChecks: (
      serviceName?: string,
    ) => Promise<MicroServiceHealthInfo[]>;
  };

  public constructor(config: { docker: Docker.DockerOptions }) {
    this.dockerConnection = new Docker(config.docker);
    const { timeout: _idleTimeout, ...streamOptions } = config.docker;
    this.dockerStreamConnection = new Docker(streamOptions);
  }

  public setHealthCollector(collector: {
    triggerHealthChecks: (
      serviceName?: string,
    ) => Promise<MicroServiceHealthInfo[]>;
  }): void {
    this.healthCollector = collector;
  }

  public triggerHealthChecks(
    serviceName?: string,
  ): Promise<MicroServiceHealthInfo[]> {
    if (this.healthCollector) {
      return this.healthCollector.triggerHealthChecks(serviceName);
    }
    return Promise.resolve([]);
  }

  /**
   * Container targeted by an action or a log request: an exact container id,
   * service name or container name, among the containers that opt in to
   * monitoring only (EV-71). Prefixes and partial names are refused: a short
   * value could otherwise reach an unrelated container.
   */
  private async resolveContainer(
    idOrServiceName: string,
  ): Promise<Docker.Container | null> {
    try {
      const containers = (
        await this.dockerConnection.listContainers({ all: true })
      ).filter((c) => isMonitoredContainer(c.Labels || {}));
      const target = idOrServiceName.replace(/^\//, "").toLowerCase();
      const match = containers.find((c) => {
        const labels = c.Labels || {};
        const composeService =
          labels["com.docker.compose.service"]?.toLowerCase();
        return (
          c.Id === idOrServiceName ||
          labels["variamos.service.name"]?.toLowerCase() === target ||
          composeService === target ||
          composeService?.replace(/-/g, "_") === target ||
          c.Names.some((n) => n.replace(/^\//, "").toLowerCase() === target)
        );
      });
      if (match) {
        return this.dockerConnection.getContainer(match.Id);
      }
    } catch (err) {
      logger.warn(
        `Could not resolve Docker container for ${idOrServiceName}: ${errorMessage(err)}`,
      );
    }
    return null;
  }

  public async startMicroService(
    request: RequestModel<string>,
    actorId: string,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    if (!request.data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Microservice ID is required",
      );
    }
    try {
      const container = await this.resolveContainer(request.data);
      if (!container) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Container not found for service ${request.data}`,
        );
      }
      await container.start();

      await MicroServiceAuditLogModel.create({
        serviceName: request.data,
        actionType: "START",
        details: { target: request.data },
        performedBy: actorId,
      });

      // No health line here: whether the service came back is for the next
      // real check to say, never an UP written without a measurement (EV-86)
    } catch (error) {
      logRepositoryError(
        "MicroServiceControlRepository.startMicroService",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to start microservice container",
      );
    }
    return response;
  }

  public async stopMicroService(
    request: RequestModel<string>,
    actorId: string,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    if (!request.data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Microservice ID is required",
      );
    }
    try {
      const container = await this.resolveContainer(request.data);
      if (!container) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Container not found for service ${request.data}`,
        );
      }
      await container.stop();

      await MicroServiceAuditLogModel.create({
        serviceName: request.data,
        actionType: "STOP",
        details: { target: request.data },
        performedBy: actorId,
      });

      // No health row: like a start or a restart, only the next check says
      // whether the service answers; a row without a measure would count in
      // the uptime and pull the mean latency down (MET-25)
    } catch (error) {
      logRepositoryError(
        "MicroServiceControlRepository.stopMicroService",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to stop microservice container",
      );
    }
    return response;
  }

  public async restartMicroService(
    request: RequestModel<string>,
    actorId: string,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    if (!request.data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Microservice ID is required",
      );
    }
    try {
      const container = await this.resolveContainer(request.data);
      if (!container) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Container not found for service ${request.data}`,
        );
      }
      await container.restart();

      await MicroServiceAuditLogModel.create({
        serviceName: request.data,
        actionType: "RESTART",
        details: { target: request.data },
        performedBy: actorId,
      });

      // No health line here: whether the service came back is for the next
      // real check to say, never an UP written without a measurement (EV-86)
    } catch (error) {
      logRepositoryError(
        "MicroServiceControlRepository.restartMicroService",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to restart microservice container",
      );
    }
    return response;
  }

  public async watchMicroServiceLogs(
    request: RequestModel<string>,
  ): Promise<ResponseModel<NodeJS.ReadableStream>> {
    const response = new ResponseModel<NodeJS.ReadableStream>(
      request.transactionId,
    );
    if (!request.data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Microservice ID is required",
      );
    }
    try {
      const container = await this.resolveContainer(request.data);
      if (!container) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          `Container not found for service ${request.data}`,
        );
      }
      const streamContainer = this.dockerStreamConnection.getContainer(
        container.id,
      );
      response.data = await streamContainer.logs({
        stdout: true,
        stderr: true,
        follow: true,
        tail: 100,
        timestamps: true,
      });
    } catch (error) {
      logRepositoryError(
        "MicroServiceControlRepository.watchMicroServiceLogs",
        error,
      );
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }
    return response;
  }

  public async queryAuditLogs(
    request: RequestModel<{ serviceName: string; limit?: number }>,
  ): Promise<ResponseModel<MicroServiceAuditEntry[]>> {
    const response = new ResponseModel<MicroServiceAuditEntry[]>(
      request.transactionId,
    );
    if (!request.data?.serviceName) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Service name is required",
      );
    }
    const { serviceName, limit = 50 } = request.data;

    try {
      const logs = await MicroServiceAuditLogModel.findAll({
        where: { serviceName },
        // The id keeps the newest of the lines written at the same time
        order: [
          ["createdAt", "DESC"],
          ["id", "DESC"],
        ],
        limit,
      });
      // Older entries stored secret values in clear: mask them on the way out
      const secretConfigs = await ConfigurationModel.findAll({
        where: { isSecret: true },
        attributes: ["key"],
      });
      const secretKeys = new Set(secretConfigs.map((c) => c.key));
      const names = await accountNames(logs.map((l) => l.performedBy));

      response.data = logs.map((l) =>
        new MicroServiceAuditEntry({
          id: l.id,
          serviceName: l.serviceName,
          actionType: l.actionType,
          details: l.details,
          performedBy: l.performedBy,
          performedByName: names.get(l.performedBy),
          createdAt: l.createdAt,
        }).withSecretsMasked(secretKeys),
      );
      response.totalCount = logs.length;
    } catch (error) {
      logRepositoryError("MicroServiceControlRepository.queryAuditLogs", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed to query audit logs",
      );
    }

    return response;
  }
}
