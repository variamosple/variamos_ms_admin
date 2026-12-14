import type { NextFunction, Request, Response } from "express";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";

/** An answer slower than this is written as a warning. */
export const SLOW_REQUEST_MS = 1000;

/**
 * Polled by the deployment check and the monitoring: never written. The path
 * itself only: /health/details asks for a session, so its answers are
 * written like those of any other route (INF-14).
 */
const NOT_LOGGED = new Set(["/health", "/health/"]);

const segmentsOf = (path: string): string[] => path.split("/").filter(Boolean);

/**
 * The route that answered, as declared (`/bugs/:id/assignees`), so that a
 * line never holds an identifier. When an error goes back up, Express has
 * already restored `baseUrl`: the prefix is taken from the path instead, as
 * many segments as the route does not declare. An address no route matched
 * keeps only the prefix of the router that answered, if any: scanners ask
 * for many such addresses.
 */
function routeOf(req: Request): string {
  const declared: unknown = req.route?.path;
  if (typeof declared === "string") {
    const path = segmentsOf(pathOf(req));
    const own = segmentsOf(declared);
    const prefix = path.slice(0, Math.max(0, path.length - own.length));
    return `/${[...prefix, ...own].join("/")}`;
  }
  return req.baseUrl ? `${req.baseUrl}/*` : "(no route)";
}

const pathOf = (req: Request): string => req.originalUrl.split("?")[0] ?? "/";

// $request_id of nginx, which the gateway writes in place of any value the
// client sent (ADR-0137): 32 hexadecimal characters
const REQUEST_ID = /^[0-9a-f]{32}$/;

/**
 * The identifier of the line nginx wrote for this request, so that both
 * lines can be found together (EV-139, EV-162). A value of another shape did
 * not come from the gateway: it is left out rather than written.
 */
function requestIdOf(req: Request): string {
  const id = req.get("x-request-id");
  return id !== undefined && REQUEST_ID.test(id) ? ` request=${id}` : "";
}

/**
 * One line per answer, once it is sent: method, route, status and duration
 * (ADM-N41), then the identifier the gateway gave the request. No address,
 * account, other header, body or query string. A server error is written as
 * an error, a slow or abandoned answer as a warning.
 */
export function requestLog(logger: ILogger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (NOT_LOGGED.has(pathOf(req))) {
      next();
      return;
    }
    const start = performance.now();
    // "close" also comes when the client leaves before the answer: a route
    // so slow that the browser gave up is the one to see
    res.once("close", () => {
      const ms = Math.round(performance.now() - start);
      const sent = res.writableFinished;
      const status = sent ? String(res.statusCode) : "aborted";
      const line = `HTTP ${req.method} ${routeOf(req)} ${status} ${ms} ms${requestIdOf(req)}`;
      if (sent && res.statusCode >= 500) logger.err(line);
      else if (!sent || ms >= SLOW_REQUEST_MS) logger.warn(line);
      else logger.info(line);
    });
    next();
  };
}
