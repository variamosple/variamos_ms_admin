import type { RequestHandler } from "express";
import {
  resolveRequestId,
  runWithRequestId,
} from "#src/common/requestContext.js";

export const REQUEST_ID_HEADER = "X-Request-Id";

/**
 * Reads and validates the incoming `X-Request-Id` header (or generates a UUID
 * when absent/invalid), echoes it on the response, and binds it to the request's
 * AsyncLocalStorage context so every log line and internal outbound call carries it.
 */
export function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const requestId = resolveRequestId(req.get("x-request-id"));
    res.setHeader(REQUEST_ID_HEADER, requestId);
    runWithRequestId(requestId, () => next());
  };
}
