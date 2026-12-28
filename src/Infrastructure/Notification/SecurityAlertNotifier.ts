import { describeError } from "#src/common/describeError.js";
import type {
  ISecurityAlertNotifier,
  SecurityAlert,
  SecurityAlertRecipient,
} from "#src/Domain/Activity/SecurityAlerts.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { INotificationDispatcher } from "#src/Domain/Notification/INotificationDispatcher.js";

/**
 * Both channels (T-24): an in-app notification, seen at once by a signed-in
 * administrator, and a mail, read even when nobody is signed in. A channel
 * that fails is logged and does not stop the other. The generic admin_alert
 * template already exists in the notification service. A security alert is
 * mandatory: muting the admin alerts never silences it (EV-99). The result
 * is the number of channels that took the alert: the notification, and each
 * mail sent or queued for another attempt (MET-28).
 */
export class SecurityAlertNotifier implements ISecurityAlertNotifier {
  public constructor(
    private readonly dispatcher: INotificationDispatcher,
    private readonly mailService: Pick<IMailService, "sendSecurityAlertMail">,
    private readonly logger: ILogger,
  ) {}

  public async notify(
    recipients: SecurityAlertRecipient[],
    alert: SecurityAlert,
  ): Promise<number> {
    const attempt = async (send: () => Promise<unknown>) => {
      try {
        return (await send()) !== "abandoned";
      } catch (error) {
        this.logger.err(
          `[SECURITY ALERTS] Delivery channel failed: ${describeError(error)}`,
        );
        return false;
      }
    };
    const taken = await Promise.all([
      attempt(() =>
        this.dispatcher.dispatchNotification({
          recipients: { userIds: recipients.map(({ userId }) => userId) },
          templateKey: "admin_alert",
          variables: { title: alert.title, body: alert.body },
          metadata: { source: "security-alerts", rule: alert.rule },
          actorId: null,
          mandatory: true,
        }),
      ),
      ...recipients.flatMap(({ email }) =>
        email
          ? [
              attempt(() =>
                this.mailService.sendSecurityAlertMail(
                  email,
                  alert.title,
                  alert.body,
                ),
              ),
            ]
          : [],
      ),
    ]);
    return taken.filter(Boolean).length;
  }
}
