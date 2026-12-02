import { hasPermissions } from "@variamosple/variamos-security";
import { type Request, type RequestHandler, Router } from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type {
  RecipientPage,
  RecipientSearch,
} from "#src/Domain/Notification/Entity/RecipientChoice.js";
import type {
  NotificationAudience,
  NotificationDispatchRequest,
  NotificationDispatchUseCase,
} from "#src/Domain/Notification/UseCase/NotificationDispatchUseCase.js";
import { actorOf } from "./actor.js";
import {
  notificationAudienceBody,
  notificationDispatchBody,
} from "./adminRequestBodies.js";
import { sendError } from "./errorResponse.js";
import { pageOf, sendInvalidPage, sendInvalidQuery } from "./pagination.js";
import { queryText } from "./queryText.js";
import { accountLimiter } from "./RateLimits.js";
import { checkedBody, validBody } from "./requestBody.js";

const TRANSACTION_ID = "dispatchNotification";
const COUNT_TRANSACTION_ID = "countNotificationRecipients";
const USERS_TRANSACTION_ID = "searchNotificationRecipientUsers";
const ROLES_TRANSACTION_ID = "queryNotificationRecipientRoles";

// A page of the account picker, and the roles in one page as the list of
// the roles serves them
const RECIPIENT_USERS_PAGE_SIZE = 20;
const RECIPIENT_ROLES_PAGE_SIZE = 100;
// Longer than any name: the search is a few typed letters
const RECIPIENT_SEARCH_MAX_LENGTH = 100;

/** Active accounts only, their address masked (FEA-11). */
const searchRecipientUsers =
  (notifications: NotificationDispatchUseCase): RequestHandler =>
  async (req, res) => {
    const page = pageOf(req.query, RECIPIENT_USERS_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, USERS_TRANSACTION_ID);
    const search = queryText(req.query.search)?.trim() ?? "";
    if (search.length > RECIPIENT_SEARCH_MAX_LENGTH) {
      return sendInvalidQuery(
        res,
        USERS_TRANSACTION_ID,
        `search is at most ${RECIPIENT_SEARCH_MAX_LENGTH.toString()} characters.`,
      );
    }
    try {
      const response = await notifications.searchRecipientUsers(
        new RequestModel<RecipientSearch>(USERS_TRANSACTION_ID, {
          search: search || null,
          ...page,
        }),
      );
      res.status(HttpStatusCodes.OK).json(response);
    } catch (error: unknown) {
      sendError(res, error, USERS_TRANSACTION_ID);
    }
  };

/** The roles, as the choice "By Role" needs them (FEA-11). */
const queryRecipientRoles =
  (notifications: NotificationDispatchUseCase): RequestHandler =>
  async (req, res) => {
    const page = pageOf(req.query, RECIPIENT_ROLES_PAGE_SIZE);
    if (!page) return sendInvalidPage(res, ROLES_TRANSACTION_ID);
    try {
      const response = await notifications.recipientRoles(
        new RequestModel<RecipientPage>(ROLES_TRANSACTION_ID, page),
      );
      res.status(HttpStatusCodes.OK).json(response);
    } catch (error: unknown) {
      sendError(res, error, ROLES_TRANSACTION_ID);
    }
  };

export const ADMIN_NOTIFICATIONS_V1_ROUTE = "/v1/admin/notifications";

export function createAdminNotificationsRouter(
  notifications: NotificationDispatchUseCase,
): Router {
  const router = Router();

  // How many accounts a dispatch would reach, for the confirmation shown
  // before sending (UX-02); nothing is sent nor recorded
  router.post(
    "/recipients/count",
    hasPermissions(["admin::notifications::dispatch"]),
    accountLimiter(COUNT_TRANSACTION_ID, "recipientCountPerAccount"),
    validBody(notificationAudienceBody, COUNT_TRANSACTION_ID),
    async (req: Request, res) => {
      try {
        const response = await notifications.countRecipients(
          new RequestModel<NotificationAudience>(
            COUNT_TRANSACTION_ID,
            checkedBody(notificationAudienceBody, req),
          ),
        );
        return res
          .status(
            response.errorCode
              ? HttpStatusCodes.BAD_REQUEST
              : HttpStatusCodes.OK,
          )
          .json(response);
      } catch (error: unknown) {
        return sendError(res, error, COUNT_TRANSACTION_ID);
      }
    },
  );

  // The accounts and roles a sender can choose, under the permission to
  // send: the page needs neither users::query nor roles::query (FEA-11)
  router.get(
    "/recipients/users",
    hasPermissions(["admin::notifications::dispatch"]),
    accountLimiter(USERS_TRANSACTION_ID, "recipientSearchPerAccount"),
    searchRecipientUsers(notifications),
  );
  router.get(
    "/recipients/roles",
    hasPermissions(["admin::notifications::dispatch"]),
    accountLimiter(ROLES_TRANSACTION_ID, "recipientSearchPerAccount"),
    queryRecipientRoles(notifications),
  );

  router.post(
    "/dispatch",
    hasPermissions(["admin::notifications::dispatch"]),
    accountLimiter(TRANSACTION_ID, "notificationDispatchPerAccount"),
    validBody(notificationDispatchBody, TRANSACTION_ID),
    async (req: Request, res) => {
      try {
        const response = await notifications.dispatch(
          new RequestModel<NotificationDispatchRequest>(TRANSACTION_ID, {
            ...checkedBody(notificationDispatchBody, req),
            actorId: actorOf(req) ?? null,
          }),
        );
        return res
          .status(
            response.errorCode
              ? HttpStatusCodes.BAD_REQUEST
              : HttpStatusCodes.OK,
          )
          .json(response);
      } catch (error: unknown) {
        return sendError(res, error, TRANSACTION_ID);
      }
    },
  );

  return router;
}
