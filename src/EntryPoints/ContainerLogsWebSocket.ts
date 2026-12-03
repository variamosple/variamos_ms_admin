import type { IncomingMessage, Server } from "node:http";
import { Readable } from "node:stream";
import { parseCookie } from "cookie";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { describeError } from "#src/common/describeError.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { fieldOf } from "#src/Domain/Core/Value/fieldOf.js";

/** Same permission as GET /v1/micro-services/:id/logs. */
export const CONTAINER_LOGS_PERMISSION = "micro-services::query";
const MAX_SERVICE_ID_LENGTH = 128;
const POLICY_VIOLATION = 1008;
/**
 * The paths of the logs socket, once nginx has removed /variamos_ms_admin:
 * "/" in production (REACT_APP_ADMIN_WS_URL ends with /variamos_ms_admin/),
 * "/ws" in the development kit. Any other path is refused (EV-143).
 */
const LOGS_SOCKET_PATHS: readonly string[] = ["/", "/ws"];
/** Open logs sockets at a time; a handful of administrators use them. */
const MAX_LOGS_SOCKETS = 20;
/** The only message expected is {"microserviceId": "..."}. */
export const MAX_LOGS_MESSAGE_BYTES = 4096;

interface ContainerLogsAccess {
  errorCode?: unknown;
  data?: { exp?: number } | null;
}

export interface ContainerLogsDependencies {
  /** Whether a browser origin may open the socket (the CORS list). */
  isAllowedOrigin: (origin: string) => boolean;
  /** Checks the session token and the logs permission. */
  checkAccess: (token: string) => Promise<ContainerLogsAccess>;
  watchLogs: (
    request: RequestModel<string>,
  ) => Promise<ResponseModel<NodeJS.ReadableStream>>;
  now?: () => number;
  /** Open sockets allowed at a time (MAX_LOGS_SOCKETS by default). */
  maxSockets?: number;
}

interface UpgradeRequest {
  url?: string;
  origin?: string;
  cookie?: string;
}

interface UpgradeRefusal {
  status: number;
  message: string;
}

const sessionTokenOf = (cookie: string | undefined): string =>
  parseCookie(cookie ?? "").authToken ?? "";

/**
 * Why an upgrade request is refused, or null when it may open a socket
 * (EV-143, AUTH-19 and INF-02). The session itself is checked once the socket
 * is open, as before: this only turns away what can never be a logs view.
 * A browser always sends Origin: a request without one is not the admin page.
 */
export function upgradeRefusal(
  request: UpgradeRequest,
  isAllowedOrigin: (origin: string) => boolean,
  openSockets: number,
  maxSockets: number = MAX_LOGS_SOCKETS,
): UpgradeRefusal | null {
  const path = (request.url ?? "").split("?")[0] ?? "";
  if (!LOGS_SOCKET_PATHS.includes(path)) {
    return { status: 404, message: "Not Found" };
  }
  if (!request.origin || !isAllowedOrigin(request.origin)) {
    return { status: 403, message: "Forbidden" };
  }
  if (sessionTokenOf(request.cookie) === "") {
    return { status: 401, message: "Unauthorized" };
  }
  if (openSockets >= maxSockets) {
    return { status: 503, message: "Service Unavailable" };
  }
  return null;
}

function serviceIdOf(message: RawData): string | null {
  try {
    const text = Buffer.isBuffer(message)
      ? message.toString("utf8")
      : String(message);
    const id: unknown = fieldOf(JSON.parse(text), "microserviceId");
    return typeof id === "string" &&
      id.trim() !== "" &&
      id.length <= MAX_SERVICE_ID_LENGTH
      ? id
      : null;
  } catch {
    return null;
  }
}

/**
 * Live container logs (EV-71 lot 1): the session must hold the logs
 * permission, the origin must be listed, the socket closes when the session
 * expires, and a connection follows one log stream at a time.
 */
// The error of a failed log request, or "not found" when it found no logs
const logsFailure = (
  response: ResponseModel<NodeJS.ReadableStream>,
  microserviceId: string,
) =>
  response.errorCode
    ? response
    : response.withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        `No Logs found for microservice with id: ${microserviceId}`,
      );

// Docker gives a Readable, destroyed to close its connection; another stream
// only stops being listened to
const discard = (logStream: NodeJS.ReadableStream | null | undefined) => {
  if (logStream instanceof Readable) logStream.destroy();
  else logStream?.removeAllListeners();
};

// Sends each chunk of the log stream, then its end, while the socket is open.
// A failed stream (Docker connection lost) is logged and reported to the
// client: an "error" event without a listener would stop the process.
const forward = (
  logStream: NodeJS.ReadableStream,
  ws: WebSocket,
  onFailure: () => void,
) => {
  logStream.on("data", (chunk: Buffer) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(chunk.toString("utf8"));
  });
  logStream.on("end", () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ message: "Log stream ended" }));
    }
  });
  logStream.on("error", (error: unknown) => {
    logger.warn(`[LOGS] Log stream failed: ${describeError(error)}`);
    onFailure();
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ error: "The log stream stopped." }));
    }
  });
};

/**
 * The log stream of a service, or null when there is none to follow: the
 * failure is told to the client, and a stream that arrives once another one
 * was asked for, or after the socket closed, is destroyed (MET-08).
 */
async function openLogStream(
  deps: Pick<ContainerLogsDependencies, "watchLogs">,
  ws: WebSocket,
  microserviceId: string,
  isCurrent: () => boolean,
): Promise<NodeJS.ReadableStream | null> {
  try {
    const response = await deps.watchLogs(
      new RequestModel("watchMicroServiceLogs", microserviceId),
    );
    if (!isCurrent() || ws.readyState !== WebSocket.OPEN) {
      discard(response.data);
      return null;
    }
    if (response.errorCode || !response.data) {
      ws.send(JSON.stringify(logsFailure(response, microserviceId)));
      return null;
    }
    return response.data;
  } catch (error) {
    logger.err(describeError(error));
    ws.send(JSON.stringify({ error: "Could not read the logs." }));
    return null;
  }
}

export function attachContainerLogsWebSocket(
  server: Server,
  deps: ContainerLogsDependencies,
): WebSocketServer {
  const now = deps.now ?? Date.now;
  const webSocketServer: WebSocketServer = new WebSocketServer({
    server,
    maxPayload: MAX_LOGS_MESSAGE_BYTES,
    verifyClient: (info, accept) => {
      const refusal = upgradeRefusal(
        {
          url: info.req.url,
          origin: info.origin,
          cookie: info.req.headers.cookie,
        },
        deps.isAllowedOrigin,
        webSocketServer.clients.size,
        deps.maxSockets,
      );
      if (refusal) accept(false, refusal.status, refusal.message);
      else accept(true);
    },
  });

  webSocketServer.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    let stream: NodeJS.ReadableStream | null = null;
    let expiryTimer: NodeJS.Timeout | null = null;
    // Each request for logs takes a new number; a stream that arrives for an
    // older one, or after the socket closed, is destroyed at once (MET-08)
    let generation = 0;
    const stopStream = () => {
      generation += 1;
      discard(stream);
      stream = null;
    };

    // Messages sent right after opening wait for the access check
    const authorized = (async () => {
      const token = sessionTokenOf(req.headers.cookie);
      const access = await deps.checkAccess(token);
      if (access.errorCode) {
        ws.close(POLICY_VIOLATION, "Access denied");
        return false;
      }
      const exp = access.data?.exp;
      if (typeof exp === "number") {
        expiryTimer = setTimeout(
          () => ws.close(POLICY_VIOLATION, "Session expired"),
          Math.max(0, exp * 1000 - now()),
        );
      }
      return true;
    })().catch((error) => {
      logger.err(describeError(error));
      ws.close(POLICY_VIOLATION, "Access denied");
      return false;
    });

    const onMessage = async (message: RawData) => {
      if (!(await authorized)) return;
      const microserviceId = serviceIdOf(message);
      if (!microserviceId) {
        ws.send(
          JSON.stringify({ error: "A valid microserviceId is required." }),
        );
        return;
      }
      stopStream();
      const requested = generation;
      const logStream = await openLogStream(
        deps,
        ws,
        microserviceId,
        () => requested === generation,
      );
      if (!logStream) return;
      stream = logStream;
      forward(logStream, ws, () => {
        if (stream === logStream) stopStream();
      });
    };
    // A failure while streaming is logged, never left unhandled
    ws.on("message", (message) => {
      onMessage(message).catch((error: unknown) => {
        logger.err(describeError(error));
      });
    });

    // An invalid frame (reserved opcode, unmasked, bad UTF-8, too large)
    // emits "error" before ws closes the socket: without this listener the
    // process stops (AUTH-19). ws closes the socket itself afterwards. The
    // client caused it: one line, without the stack, so it cannot flood the log.
    ws.on("error", (error) => {
      logger.warn(`[LOGS] WebSocket error: ${errorMessage(error)}`);
      stopStream();
    });

    ws.on("close", () => {
      stopStream();
      if (expiryTimer) clearTimeout(expiryTimer);
    });
  });

  return webSocketServer;
}
