import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { WebSocket } from "ws";
import { describeError } from "#src/common/describeError.js";
import logger from "#src/common/logger.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

/** Why the logs cannot be shown, read by the screen. */
export type LogsErrorCode =
  | "invalid-request"
  | "not-found"
  | "read-failed"
  | "stream-failed"
  | "access-denied"
  | "session-expired";

/**
 * A frame of the logs socket. Every frame is one JSON message, so that a
 * refusal or an error is never shown as a line of the logs.
 */
export type LogsMessage =
  | { type: "line"; text: string }
  | { type: "end" }
  | { type: "error"; code: LogsErrorCode; message: string };

/** Maximum queued outbound bytes per logs socket before dropping slow clients. */
export const MAX_LOGS_BUFFERED_BYTES = 1024 * 1024;
const POLICY_VIOLATION = 1008;

/** Sends a message while the socket is open; a closing socket gets nothing. */
export const sendLogsMessage = (ws: WebSocket, message: LogsMessage) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
};

export const logsErrorMessage = (
  code: LogsErrorCode,
  message: string,
): LogsMessage => ({
  type: "error",
  code,
  message,
});

const logsFailure = (
  response: ResponseModel<NodeJS.ReadableStream>,
  microserviceId: string,
): LogsMessage =>
  !response.errorCode ||
  response.errorCode === DomainErrorCodes.ENTITY_NOT_FOUND
    ? logsErrorMessage(
        "not-found",
        response.message || `No logs found for the service ${microserviceId}.`,
      )
    : logsErrorMessage(
        "read-failed",
        response.message || "Could not read the logs.",
      );

const ignoreStreamError = () => undefined;

/**
 * Docker gives a Readable, destroyed to close its connection; another stream
 * only stops being listened to. Attaches a no-op error listener before
 * destroy() so a synchronous or delayed stream error never crashes the process.
 */
export const discardLogStream = (
  logStream: NodeJS.ReadableStream | null | undefined,
) => {
  if (!logStream) return;
  logStream.removeAllListeners();
  logStream.on("error", ignoreStreamError);
  if (logStream instanceof Readable) logStream.destroy();
};

/**
 * Sends each chunk of the log stream, then its end, while the socket is open.
 * Uses StringDecoder so multi-byte UTF-8 characters split across TCP chunks
 * are decoded intact, and applies backpressure when ws.bufferedAmount grows.
 */
export const forwardLogStream = (
  logStream: NodeJS.ReadableStream,
  ws: WebSocket,
  onFailure: () => void,
  maxBufferedBytes: number,
) => {
  const decoder = new StringDecoder("utf8");
  const highWaterBytes = Math.max(1, Math.floor(maxBufferedBytes / 4));
  let paused = false;
  let stopped = false;

  const resumeIfDrained = () => {
    if (stopped || !paused) return;
    if (ws.bufferedAmount < highWaterBytes) {
      paused = false;
      logStream.resume();
    }
  };

  logStream.on("data", (chunk: Buffer | string) => {
    if (stopped || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount >= maxBufferedBytes) {
      stopped = true;
      onFailure();
      ws.close(POLICY_VIOLATION, "Slow consumer");
      return;
    }
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (text.length === 0) return;
    const payload = JSON.stringify({
      type: "line",
      text,
    } satisfies LogsMessage);
    if (ws.bufferedAmount + Buffer.byteLength(payload) >= highWaterBytes) {
      paused = true;
      logStream.pause();
      ws.send(payload, resumeIfDrained);
    } else {
      ws.send(payload);
    }
  });
  logStream.on("end", () => {
    if (stopped) return;
    const tail = decoder.end();
    if (tail.length > 0) sendLogsMessage(ws, { type: "line", text: tail });
    sendLogsMessage(ws, { type: "end" });
  });
  logStream.on("error", (error: unknown) => {
    if (stopped) return;
    stopped = true;
    logger.warn(`[LOGS] Log stream failed: ${describeError(error)}`);
    onFailure();
    sendLogsMessage(
      ws,
      logsErrorMessage("stream-failed", "The log stream stopped."),
    );
  });
};

/**
 * Opens the log stream of a service, or returns null on failure. Any stream
 * that resolves after another request or after the socket closed is discarded.
 */
export async function openLogStream(
  watchLogs: (
    request: RequestModel<string>,
  ) => Promise<ResponseModel<NodeJS.ReadableStream>>,
  ws: WebSocket,
  microserviceId: string,
  isCurrent: () => boolean,
): Promise<NodeJS.ReadableStream | null> {
  try {
    const response = await watchLogs(
      new RequestModel("watchMicroServiceLogs", microserviceId),
    );
    if (!isCurrent() || ws.readyState !== WebSocket.OPEN) {
      discardLogStream(response.data);
      return null;
    }
    if (response.errorCode || !response.data) {
      sendLogsMessage(ws, logsFailure(response, microserviceId));
      return null;
    }
    return response.data;
  } catch (error) {
    logger.err(describeError(error));
    sendLogsMessage(
      ws,
      logsErrorMessage("read-failed", "Could not read the logs."),
    );
    return null;
  }
}
