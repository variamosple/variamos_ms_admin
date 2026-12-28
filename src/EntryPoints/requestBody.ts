import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { MAX_INT4 } from "./routeIds.js";

// Sizes well above every business rule: they stop a payload that no form
// sends, the domain still gives its own message for a value it refuses
export const EMAIL_MAX = 254;
export const NAME_MAX = 255;
export const SECRET_MAX = 1024;

/** Whether a string (or nested JSON value) contains a NUL byte PostgreSQL rejects. */
export function hasNullByte(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0");
  if (Array.isArray(value)) return value.some(hasNullByte);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(
      ([k, v]) => k.includes("\0") || hasNullByte(v),
    );
  }
  return false;
}

/** A string of at most `max` characters without NUL bytes. */
export const safeString = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes("\0"), "Invalid character.");

/**
 * Text of at most `max` characters without NUL bytes. A missing field reads
 * as empty text: the routes and the domain already treated a missing value
 * and "" alike, and refuse it with their usual message.
 */
export const text = (max: number) => safeString(max).default("");

/** Text without NUL bytes that may be missing, for a route that treats absence apart. */
export const optionalText = (max: number) => safeString(max).optional();

/** A database id: a positive 32-bit integer, sent as a number or as digits. */
export const numericId = z
  .union([
    z.number().int().min(1).max(MAX_INT4),
    z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((raw) => {
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= 1 && value <= MAX_INT4;
      }),
  ])
  .optional();

/**
 * Reads the body of a request against its schema. The schema checks the shape
 * only: the type, size and character safety of each field; unknown fields are
 * dropped. On a mismatch, answers 400 INVALID_INPUT naming the field, never
 * its value, and returns undefined.
 */
export function readBody<S extends z.ZodType>(
  schema: S,
  req: Request,
  res: Response,
  transactionId: string,
): z.infer<S> | undefined {
  const parsed = schema.safeParse(req.body ?? {});
  if (parsed.success) return parsed.data;

  const field = (parsed.error.issues[0]?.path ?? []).map(String).join(".");
  res
    .status(HttpStatusCodes.BAD_REQUEST)
    .json(
      new ResponseModel<never>(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        field ? `The field "${field}" is invalid.` : "The request is invalid.",
      ),
    );
  return undefined;
}

/**
 * The body that validBody already checked, typed by the same schema. The
 * second parse cannot fail on a body that passed the first; it gives the
 * type that the middleware cannot hand over.
 */
export const checkedBody = <S extends z.ZodType>(
  schema: S,
  req: Request,
): z.infer<S> => schema.parse(req.body);

/**
 * readBody as a middleware, for a route whose access check reads the body
 * before the handler: the request goes on with the checked body only.
 */
export const validBody =
  (schema: z.ZodType, transactionId: string): RequestHandler =>
  (req, res, next) => {
    const body = readBody(schema, req, res, transactionId);
    if (body === undefined) return;
    req.body = body;
    next();
  };
