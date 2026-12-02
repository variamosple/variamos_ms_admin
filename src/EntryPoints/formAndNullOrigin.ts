import type { RequestHandler } from "express";
import { RouteError } from "#src/common/classes.js";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { AUTH_ROUTE } from "./authContext.js";
import { errorResponse } from "./errorResponse.js";

/**
 * The only route that reads a form and accepts the origin "null": Google
 * posts its sign-in there from its own page (AUTH-08). Any other page that
 * posts a form, or posts from a sandboxed frame or with no referrer, is
 * refused: a third-party page could otherwise sign a visitor in to another
 * account, sign them out, or set the page to go back to (FRS-22).
 */
export const GOOGLE_CALLBACK_PATH = `${AUTH_ROUTE}/google/callback`;

/** Methods that change nothing: served as before, without CORS headers. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const refuse = (status: number, message: string): RequestHandler => {
  const { body } = errorResponse(new RouteError(status, message));
  return (_req, res) => {
    res.status(status).json(body);
  };
};

const unsupportedForm = refuse(
  HttpStatusCodes.UNSUPPORTED_MEDIA_TYPE,
  "Send the request body as JSON.",
);

const originNotAllowed = refuse(
  HttpStatusCodes.FORBIDDEN,
  "Origin not allowed.",
);

/** 415 for a form body anywhere but the Google callback. */
export const formOnlyOnGoogleCallback: RequestHandler = (req, res, next) => {
  if (
    req.path !== GOOGLE_CALLBACK_PATH &&
    req.is("application/x-www-form-urlencoded")
  ) {
    unsupportedForm(req, res, next);
    return;
  }
  next();
};

/** 403 for a write from the origin "null" anywhere but the Google callback. */
export const nullOriginOnlyOnGoogleCallback: RequestHandler = (
  req,
  res,
  next,
) => {
  if (
    req.headers.origin === "null" &&
    !READ_METHODS.has(req.method) &&
    req.path !== GOOGLE_CALLBACK_PATH
  ) {
    originNotAllowed(req, res, next);
    return;
  }
  next();
};
