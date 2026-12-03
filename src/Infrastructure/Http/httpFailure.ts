import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";

interface FailedResponse {
  status?: unknown;
  data?: unknown;
}

/**
 * Response carried by a failed HTTP call (axios puts it in `response`).
 * Read without trusting the shape: a `catch` receives `unknown`.
 */
function responseOf(error: unknown): FailedResponse | undefined {
  if (typeof error !== "object" || error === null || !("response" in error)) {
    return undefined;
  }
  const { response } = error;
  return typeof response === "object" && response !== null
    ? response
    : undefined;
}

/** HTTP status of a failed call, undefined when no response came back. */
export function httpStatus(error: unknown): unknown {
  return responseOf(error)?.status;
}

/** Longest text kept of a failure: a body may be a whole HTML page. */
const MAX_FAILURE_LENGTH = 300;

/**
 * What to log of a failed call, as text (INF-08): the HTTP status and the
 * `message` of the body, else the error message. The common logger writes an
 * object as "[object Object]"; the headers are never read (tokens).
 */
export function httpFailure(error: unknown): string {
  const status = httpStatus(error);
  const message = httpFailureMessage(error);
  const text =
    typeof status === "number" ? `HTTP ${status}: ${message}` : message;
  return text.slice(0, MAX_FAILURE_LENGTH);
}

/** The `message` field of the response body, else the error message. */
export function httpFailureMessage(error: unknown): string {
  const data = responseOf(error)?.data;
  const apiMessage =
    typeof data === "object" &&
    data !== null &&
    "message" in data &&
    typeof data.message === "string"
      ? data.message
      : "";
  return apiMessage || errorMessage(error) || "Unknown error";
}
