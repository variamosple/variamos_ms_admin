import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import { isAnnouncedConfiguration } from "#src/Domain/Configuration/Entity/AnnouncedConfigurationKeys.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  type RecipientPage,
  type RecipientRole,
  type RecipientSearch,
  type RecipientUser,
  recipientUserOf,
} from "../Entity/RecipientChoice.js";
import {
  type INotificationDispatcher,
  NotificationRefusedError,
} from "../INotificationDispatcher.js";
import type { INotificationRecipientDirectory } from "../INotificationRecipientDirectory.js";

// As the route reads them: recipientsOf refuses an unknown audience, and
// dispatch a missing title or body
export interface NotificationAudience {
  audience?: string;
  roles?: string[];
  userIds?: string[];
}

export interface NotificationDispatchRequest extends NotificationAudience {
  title?: string;
  body?: string;
  actorId: string | null;
  // Chosen by the interface for one message, the same when the
  // administrator sends it again after an error (EV-99, CA-NT-05)
  eventId?: string;
  // The keys of the settings this message announces, recorded with it
  // (EV-115 lot A)
  announces?: string[];
}

/**
 * Recipients of one request to the notification service: the service takes
 * at most 5,000 ids in a body of at most 100 kB, and 500 ids of up to 100
 * characters stay far within it with the longest message (NOT-04).
 */
const RECIPIENTS_PER_REQUEST = 500;

/**
 * Administrator notifications (T-18 lot 3b): who an audience reaches, and
 * the dispatch itself, recorded in the activity journal without the body of
 * the message (T-24).
 */
export class NotificationDispatchUseCase {
  public constructor(
    private readonly recipients: INotificationRecipientDirectory,
    private readonly dispatcher: INotificationDispatcher,
    private readonly journal: IActivityJournal,
  ) {}

  /** How many accounts a dispatch would reach; nothing is sent nor recorded. */
  public async countRecipients(
    request: RequestModel<NotificationAudience>,
  ): Promise<ResponseModel<{ count: number }>> {
    const response = new ResponseModel<{ count: number }>(
      request.transactionId,
    );
    const recipients = await this.recipientsOf(request.data ?? {});
    if ("refusal" in recipients) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        recipients.refusal,
      );
    }
    return response.withResponse({ count: recipients.ids.length });
  }

  /**
   * The active accounts a sender can choose, their address masked (FEA-11):
   * the page needs only the permission to send, not users::query.
   */
  public async searchRecipientUsers(
    request: RequestModel<RecipientSearch>,
  ): Promise<ResponseModel<RecipientUser[]>> {
    const response = new ResponseModel<RecipientUser[]>(request.transactionId);
    const search = request.data ?? {
      search: null,
      pageNumber: 1,
      pageSize: 20,
    };
    const { rows, total } = await this.recipients.searchActiveUsers(search);
    return response.withResponse(rows.map(recipientUserOf), total);
  }

  /** The roles a sender can choose (FEA-11), without roles::query. */
  public async recipientRoles(
    request: RequestModel<RecipientPage>,
  ): Promise<ResponseModel<RecipientRole[]>> {
    const response = new ResponseModel<RecipientRole[]>(request.transactionId);
    const page = request.data ?? { pageNumber: 1, pageSize: 100 };
    const { rows, total } = await this.recipients.roles(page);
    return response.withResponse(rows, total);
  }

  public async dispatch(
    request: RequestModel<NotificationDispatchRequest>,
  ): Promise<ResponseModel<void>> {
    const data: NotificationDispatchRequest = request.data ?? { actorId: null };
    let recipientCount = 0;

    return await withJournal(
      this.journal,
      {
        actorId: data.actorId,
        action: "notification.dispatch",
        entityType: "notification",
        after: {
          audience: data.audience ?? null,
          roles: data.roles ?? null,
          title: data.title ?? null,
          announces: data.announces ?? null,
        },
        transactionId: request.transactionId,
      },
      async () => {
        const response = new ResponseModel<void>(request.transactionId);
        if (!data.title || !data.body) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "Title and body are required.",
          );
        }
        if (data.announces?.some((key) => !isAnnouncedConfiguration(key))) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "This setting is not one that users are told about.",
          );
        }
        const recipients = await this.recipientsOf(data);
        if ("refusal" in recipients) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            recipients.refusal,
          );
        }
        const { ids } = recipients;
        if (ids.length === 0) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "No active account in this audience.",
          );
        }
        recipientCount = ids.length;

        if (!(await this.sendInBatches(ids, data, data.title, data.body))) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "The notification service refused this message.",
          );
        }
        response.message = "Notification dispatched successfully.";
        return response;
      },
      () => ({
        after: {
          audience: data.audience,
          roles: data.roles ?? null,
          title: data.title,
          recipientCount,
          announces: data.announces ?? null,
        },
      }),
    );
  }

  /**
   * Sends the message to `ids`, a request per batch; false when the service
   * refuses it. The same key for every batch: the service keeps one
   * notification per recipient and key, so a dispatch sent again after a
   * failed batch reaches only those it missed (EV-99, CA-NT-05).
   */
  private async sendInBatches(
    ids: string[],
    { actorId, eventId }: NotificationDispatchRequest,
    title: string,
    body: string,
  ): Promise<boolean> {
    // Prefixed: the keys of other senders cannot meet these
    const key = eventId ? { eventId: `admin-dispatch:${eventId}` } : {};
    try {
      for (const batch of batchesOf(ids, RECIPIENTS_PER_REQUEST)) {
        await this.dispatcher.dispatchNotification({
          recipients: { userIds: batch },
          templateKey: "admin_alert",
          variables: { title, body },
          actorId,
          ...key,
        });
      }
      return true;
    } catch (error) {
      if (error instanceof NotificationRefusedError) return false;
      throw error;
    }
  }

  // Active accounts of the audience, or why the audience is refused
  private async recipientsOf({
    audience,
    roles,
    userIds,
  }: NotificationAudience): Promise<{ ids: string[] } | { refusal: string }> {
    if (audience === "broadcast") {
      return { ids: await this.recipients.activeUserIds() };
    }
    if (audience === "role") {
      if (!roles || roles.length === 0) {
        return { refusal: "At least one role is required for role audience." };
      }
      return { ids: await this.recipients.activeUserIdsWithRoles(roles) };
    }
    if (audience === "users") {
      if (!userIds || userIds.length === 0) {
        return {
          refusal: "At least one user ID is required for users audience.",
        };
      }
      // Only active accounts, as for the other audiences
      return { ids: await this.recipients.activeUserIdsAmong(userIds) };
    }
    return { refusal: "Invalid audience type." };
  }
}

const batchesOf = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
