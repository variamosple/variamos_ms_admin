import type { Response } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

/*
 * The only readers of the ids of a route (EV-144 lot 1, AUTH-01, AUTH-02).
 * The hierarchy guard and the route handlers read the same value with the
 * same function: a value the guard cannot read is refused, never passed on
 * to a handler that would read it another way ("3.5" read as 3, an account
 * id in capitals found by the database but not by the guard).
 */

// Digits only, as numericId for the bodies: no sign, decimal, exponent or hex
const DIGITS = /^\d{1,15}$/;

// The canonical form of a uuid, in any case: no braces, no missing dashes
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** A positive integer, given as a number or as digits, or null. */
export const toId = (value: unknown): number | null => {
  let id: number;
  if (typeof value === "number") id = value;
  else if (typeof value === "string" && DIGITS.test(value)) id = Number(value);
  else return null;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** An account id (a uuid) in lower case, or null. */
export const toUserId = (value: unknown): string | null =>
  typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;

/** Answers 400 INVALID_INPUT with the reason. */
export const refuseInput = (
  res: Response,
  transactionId: string,
  reason: string,
): void => {
  res
    .status(HttpStatusCodes.BAD_REQUEST)
    .json(
      new ResponseModel<void>(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        reason,
      ),
    );
};

/** Answers 400 for a route id that toId or toUserId could not read. */
export const refuseId = (
  res: Response,
  transactionId: string,
  name: string,
): void => refuseInput(res, transactionId, `${name} is not a valid id.`);
