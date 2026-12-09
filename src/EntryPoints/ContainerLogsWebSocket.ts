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
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import {
  isCutOff,
  isPastMaxAge,
  type SessionTimes,
  sessionStartOf,
} from "#src/Domain/Session/SessionLimits.js";

/** Same permission as GET /v1/micro-services/:id/logs. */
export const CONTAINER_LOGS_PERMISSION = "micro-services::query";
const MAX_SERVICE_ID_LENGTH = 128;
const POLICY_VIOLATION = 1008;
const ACCESS_DENIED = "Your account may not read the logs of the services.";
const SESSION_EXPIRED = "Your session has expired: sign in again.";
const INTERNAL_ERROR = 1011;
const SESSION_UNCHECKED =
  "The session could not be checked again: resume to reconnect.";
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
/**
 * Ping interval of the open sockets. nginx closes a socket that has been
 * silent for its read timeout (60 s by default): a ping every 30 s keeps a
 * quiet log stream open, and a client that missed the previous ping is gone
 * (SRV-21).
 */
const LOGS_HEARTBEAT_MS = 30_000;

/** Why the logs cannot be shown, read by the screen (FEA-10). */
type LogsErrorCode =
  | "invalid-request"
  | "not-found"
  | "read-failed"
  | "stream-failed"
  | "access-denied"
  | "session-expired";

/**
 * A frame of the logs socket. Every frame is one JSON message, so that a
 * refusal or an error is never shown as a line of the logs (FEA-10).
 */
type LogsMessage =
  | { type: "line"; text: string }
  | { type: "end" }
  | { type: "error"; code: LogsErrorCode; message: string };

interface ContainerLogsAccess {
  errorCode?: unknown;
  /**
   * The session token: its account, when it was issued, when it expires,
   * and when its account signed in (auth_time, EV-163).
   */
  data?: {
    sub?: string;
    iat?: number;
    exp?: number;
    auth_time?: number;
  } | null;
}

/**
 * What the account allows once the token the socket was opened with has
 * expired: "unchecked" when it could not be read.
 */
export type LogsSessionCheck =
  | "allowed"
  | "access-denied"
  | "session-expired"
  | "unchecked";

/**
 * What ends an open logs socket besides its account (EV-163, ADR-0139):
 * the times of the token it was opened with, and the cutoffs.
 */
interface SessionEnding {
  times: SessionTimes;
  cutoffs: Pick<ISessionCutoffRepository, "cutoffOf">;
}

/** The account read again for an open logs socket. */
interface SessionAccounts {
  sessionUser: (
    request: RequestModel<string>,
  ) => Promise<ResponseModel<{ permissions?: string[] }>>;
}

/**
 * Reads the account again, as GET /auth/session-info does before it renews a
 * session: a closed or missing account ends the session, an account without
 * the logs permission is refused, a failed read is not a decision.
 */
export async function checkLogsSessionAgain(
  accounts: SessionAccounts,
  accountId: string,
  ending?: SessionEnding,
): Promise<LogsSessionCheck> {
  // As session-info: past 7 days, or cut by its account, it has ended
  if (ending) {
    const { times, cutoffs } = ending;
    if (isPastMaxAge(times.auth_time)) return "session-expired";
    try {
      const cutoff = await cutoffs.cutoffOf(accountId);
      if (isCutOff(sessionStartOf(times), cutoff)) return "session-expired";
    } catch {
      return "unchecked";
    }
  }
  const response = await accounts.sessionUser(
    new RequestModel("checkLogsSessionAgain", accountId),
  );
  if (response.errorCode === DomainErrorCodes.SYSTEM_ERROR) return "unchecked";
  if (response.errorCode || !response.data) return "session-expired";
  return response.data.permissions?.includes(CONTAINER_LOGS_PERMISSION)
    ? "allowed"
    : "access-denied";
}

export interface ContainerLogsDependencies {
  /** Whether a browser origin may open the socket (the CORS list). */
  isAllowedOrigin: (origin: string) => boolean;
  /** Checks the session token and the logs permission. */
  checkAccess: (token: string) => Promise<ContainerLogsAccess>;
  /**
   * Reads the account again when the token of the socket expires. The page
   * renews its token only after it has expired (session-info, once a minute),
   * which the open socket cannot see: the socket checks the account itself.
   */
  checkSessionAgain: (
    accountId: string,
    times: SessionTimes,
  ) => Promise<LogsSessionCheck>;
  watchLogs: (
    request: RequestModel<string>,
  ) => Promise<ResponseModel<NodeJS.ReadableStream>>;
  now?: () => number;
  /** Open sockets allowed at a time (MAX_LOGS_SOCKETS by default). */
  maxSockets?: number;
  /** Ping interval (LOGS_HEARTBEAT_MS by default). */
  heartbeatMs?: number;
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

// Sends a message while the socket is open; a closing socket gets nothing
const sendMessage = (ws: WebSocket, message: LogsMessage) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
};

const errorMessageOf = (code: LogsErrorCode, message: string): LogsMessage => ({
  type: "error",
  code,
  message,
});

// Tells the client why, then closes: the close reason alone is not shown
const closeWith = (ws: WebSocket, code: LogsErrorCode, message: string) => {
  sendMessage(ws, errorMessageOf(code, message));
  ws.close(
    POLICY_VIOLATION,
    code === "session-expired" ? "Session expired" : "Access denied",
  );
};

// The account could not be read again: the screen offers to reconnect, which
// checks the session from the start
const closeUnchecked = (ws: WebSocket) => {
  sendMessage(ws, errorMessageOf("read-failed", SESSION_UNCHECKED));
  ws.close(INTERNAL_ERROR, "Session not checked");
};

// The error of a failed log request, or "not found" when it found no logs
const logsFailure = (
  response: ResponseModel<NodeJS.ReadableStream>,
  microserviceId: string,
): LogsMessage =>
  !response.errorCode ||
  response.errorCode === DomainErrorCodes.ENTITY_NOT_FOUND
    ? errorMessageOf(
        "not-found",
        response.message || `No logs found for the service ${microserviceId}.`,
      )
    : errorMessageOf(
        "read-failed",
        response.message || "Could not read the logs.",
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
    sendMessage(ws, { type: "line", text: chunk.toString("utf8") });
  });
  logStream.on("end", () => {
    sendMessage(ws, { type: "end" });
  });
  logStream.on("error", (error: unknown) => {
    logger.warn(`[LOGS] Log stream failed: ${describeError(error)}`);
    onFailure();
    sendMessage(ws, errorMessageOf("stream-failed", "The log stream stopped."));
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
      sendMessage(ws, logsFailure(response, microserviceId));
      return null;
    }
    return response.data;
  } catch (error) {
    logger.err(describeError(error));
    sendMessage(ws, errorMessageOf("read-failed", "Could not read the logs."));
    return null;
  }
}

/**
 * Pings every open socket each `intervalMs`, and ends the ones that did not
 * answer the previous ping (SRV-21). The pings are what nginx reads from the
 * admin while the logs are quiet. Stops with the server.
 */
function keepSocketsAlive(
  webSocketServer: WebSocketServer,
  intervalMs: number,
): void {
  const answered = new WeakSet<WebSocket>();
  webSocketServer.on("connection", (ws: WebSocket) => {
    answered.add(ws);
    ws.on("pong", () => answered.add(ws));
  });
  const timer = setInterval(() => {
    for (const client of webSocketServer.clients) {
      if (!answered.has(client)) {
        client.terminate();
        continue;
      }
      answered.delete(client);
      client.ping();
    }
  }, intervalMs);
  // The pings never keep the process alive on their own
  timer.unref();
  webSocketServer.on("close", () => clearInterval(timer));
}

/**
 * Keeps the socket while its session lives (ADM-socket-expiration). Each time
 * the token's lifetime has passed, the account is read again: the socket goes
 * on for another lifetime, or closes with the reason. A token without account
 * or issue date closes at its expiry, as before.
 */
function watchSession(
  ws: WebSocket,
  session: { sub?: string; iat?: number; exp: number; auth_time?: number },
  deps: Pick<ContainerLogsDependencies, "checkSessionAgain">,
  now: () => number,
): () => void {
  let timer: NodeJS.Timeout | null = null;
  const { sub, iat, exp, auth_time } = session;
  const lifetimeMs =
    typeof iat === "number" && exp > iat ? (exp - iat) * 1000 : 0;

  const checkAgain = async () => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!sub || lifetimeMs === 0) {
      closeWith(ws, "session-expired", SESSION_EXPIRED);
      return;
    }
    const check = await deps
      .checkSessionAgain(sub, { iat, auth_time })
      .catch((error: unknown) => {
        logger.err(describeError(error));
        return "unchecked" as const;
      });
    if (ws.readyState !== WebSocket.OPEN) return;
    if (check === "allowed") wakeAt(now() + lifetimeMs);
    else if (check === "unchecked") closeUnchecked(ws);
    else
      closeWith(
        ws,
        check,
        check === "access-denied" ? ACCESS_DENIED : SESSION_EXPIRED,
      );
  };
  const wakeAt = (atMs: number) => {
    timer = setTimeout(
      () => {
        timer = null;
        void checkAgain();
      },
      Math.max(0, atMs - now()),
    );
  };

  wakeAt(exp * 1000);
  return () => {
    if (timer) clearTimeout(timer);
  };
}

/**
 * Live container logs (EV-71 lot 1): the session must hold the logs
 * permission, the origin must be listed, the socket stays open while the
 * session lives, and a connection follows one log stream at a time. Every
 * frame is a LogsMessage (FEA-10), and the sockets are pinged (SRV-21).
 */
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

  keepSocketsAlive(webSocketServer, deps.heartbeatMs ?? LOGS_HEARTBEAT_MS);

  webSocketServer.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    let stream: NodeJS.ReadableStream | null = null;
    let stopWatchingSession: (() => void) | null = null;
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
        closeWith(ws, "access-denied", ACCESS_DENIED);
        return false;
      }
      const exp = access.data?.exp;
      // A socket closed during the check needs no watch: its close is past
      if (typeof exp === "number" && ws.readyState === WebSocket.OPEN) {
        stopWatchingSession = watchSession(
          ws,
          {
            sub: access.data?.sub,
            iat: access.data?.iat,
            exp,
            auth_time: access.data?.auth_time,
          },
          deps,
          now,
        );
      }
      return true;
    })().catch((error) => {
      logger.err(describeError(error));
      closeWith(ws, "access-denied", ACCESS_DENIED);
      return false;
    });

    const onMessage = async (message: RawData) => {
      if (!(await authorized)) return;
      const microserviceId = serviceIdOf(message);
      if (!microserviceId) {
        sendMessage(
          ws,
          errorMessageOf(
            "invalid-request",
            "A valid microserviceId is required.",
          ),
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
      stopWatchingSession?.();
    });
  });

  return webSocketServer;
}
