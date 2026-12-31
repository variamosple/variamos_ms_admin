import { writeLogLine } from "./logOutput.js";
import { getRequestId } from "./requestContext.js";

type LogLevel = "info" | "warn" | "error";

const SERVICE_NAME = "variamos_ms_admin";

function writeLog(level: LogLevel, content: unknown): void {
  const requestId = getRequestId();
  const entry = {
    time: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    ...(requestId ? { requestId } : {}),
    // Always coerce content to text before serializing so raw Error objects
    // or plain objects never expose internal fields (headers, SQL params, secrets).
    msg: String(content),
  };
  writeLogLine(
    level === "info" ? "stdout" : "stderr",
    `${JSON.stringify(entry)}\n`,
  );
}

/**
 * Structured NDJSON logger for the service. Every line includes ISO timestamp,
 * level, service name, optional AsyncLocalStorage `requestId`, and text message.
 */
const logger = {
  info: (content: unknown) => writeLog("info", content),
  warn: (content: unknown) => writeLog("warn", content),
  err: (content: unknown) => writeLog("error", content),
};

export default logger;
