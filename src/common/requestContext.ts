import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

// nginx $request_id (32 lowercase hex chars) or standard lowercase UUID
const NGINX_REQUEST_ID = /^[0-9a-f]{32}$/;
const UUID_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface RequestContextStore {
  readonly requestId: string;
}

const requestContext = new AsyncLocalStorage<RequestContextStore>();

/** True for a safe gateway ($request_id) or lowercase UUID correlation ID. */
export const isValidRequestId = (value: string | undefined): value is string =>
  value !== undefined &&
  (NGINX_REQUEST_ID.test(value) || UUID_REQUEST_ID.test(value));

/** Returns a validated incoming request ID, or generates a fresh UUID. */
export const resolveRequestId = (headerValue: string | undefined): string =>
  isValidRequestId(headerValue) ? headerValue : randomUUID();

/** Runs `fn` with `requestId` bound to the current async execution context. */
export const runWithRequestId = <T>(requestId: string, fn: () => T): T =>
  requestContext.run({ requestId }, fn);

/** The correlation ID of the active HTTP request, if any. */
export const getRequestId = (): string | undefined =>
  requestContext.getStore()?.requestId;

/** Outbound HTTP header carrying the active request ID, or empty outside a request. */
export const requestIdHeaders = (): Record<string, string> => {
  const requestId = getRequestId();
  return requestId ? { "x-request-id": requestId } : {};
};
