import type { Request, Response } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";

/** The largest page a list route answers. */
const MAX_PAGE_SIZE = 100;
/** Upper bound on page numbers to avoid excessive SQL offsets. */
const MAX_PAGE_NUMBER = 10_000;

export interface Page {
  pageNumber: number;
  pageSize: number;
}

/**
 * A whole number from 1 to `max` read from the query string; `fallback`
 * when it is left out, null when it is not valid.
 */
export const wholeNumber = (
  value: unknown,
  fallback: number,
  max: number,
): number | null => {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max
    ? parsed
    : null;
};

/**
 * The page a list route serves: `pageNumber` and `pageSize` are whole
 * numbers from 1, `pageSize` at most {@link MAX_PAGE_SIZE}; left out, the
 * first page of `defaultSize` rows. Null when the query string asks for a
 * page that is not valid (INF-01).
 */
export function pageOf(
  query: Request["query"],
  defaultSize: number,
): Page | null {
  const pageNumber = wholeNumber(query.pageNumber, 1, MAX_PAGE_NUMBER);
  const pageSize = wholeNumber(query.pageSize, defaultSize, MAX_PAGE_SIZE);
  return pageNumber === null || pageSize === null
    ? null
    : { pageNumber, pageSize };
}

/** The 400 answer to a page that is not valid. */
export function sendInvalidPage(res: Response, transactionId: string): void {
  sendInvalidQuery(
    res,
    transactionId,
    `pageNumber and pageSize are whole numbers from 1, pageNumber at most ${MAX_PAGE_NUMBER}, pageSize at most ${MAX_PAGE_SIZE}.`,
  );
}

/** The 400 answer to a query string value that is not valid. */
export function sendInvalidQuery(
  res: Response,
  transactionId: string,
  message: string,
): void {
  res
    .status(HttpStatusCodes.BAD_REQUEST)
    .json(
      new ResponseModel(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        message,
      ),
    );
}
