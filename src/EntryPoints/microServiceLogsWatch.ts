import { Readable } from "node:stream";
import type { Request, RequestHandler } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { MicroServiceQueryUseCase } from "#src/Domain/MicroService/UseCase/MicroServiceQueryUseCase.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";

/** GET /v1/micro-services/:microserviceId/logs/watch: the live log stream. */
export const watchMicroServiceLogs =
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
      // The Docker stream follows the container: it is closed when the client
      // goes, or it would stay open until the container stops (MET-08)
      req.on("close", () => {
        if (stream instanceof Readable) stream.destroy();
        else stream.removeAllListeners();
      });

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
