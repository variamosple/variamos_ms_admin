import { announcedInstant } from "#src/Domain/Configuration/Entity/AnnouncedConfigurationKeys.js";
import type { ScheduledConfigurationChange } from "#src/Domain/Configuration/Entity/ScheduledConfigurationChange.js";
import type { IScheduledChangeNotifier } from "#src/Domain/Configuration/Service/IScheduledChangeNotifier.js";
import type { NotificationClient } from "./NotificationClient.js";

// No account behind it: nobody to tell
const NO_AUTHOR = "system";

// The value as the message quotes it: a long one would make the
// notification service refuse the text (NOT-04)
const VALUE_SHOWN_MAX = 200;

const shown = (value: unknown): string => {
  const text = JSON.stringify(value);
  return text.length > VALUE_SHOWN_MAX
    ? `${text.slice(0, VALUE_SHOWN_MAX)}…`
    : text;
};

/**
 * Tells the author of a planned change that it was not applied (EV-115
 * lot B), through the generic admin_alert template: no new template row to
 * create in production.
 */
export class ScheduledChangeNotifier implements IScheduledChangeNotifier {
  public constructor(private readonly client: NotificationClient) {}

  public async notifyNotApplied(
    change: ScheduledConfigurationChange,
    reason: string,
  ): Promise<void> {
    // Whoever planned it, and whoever moved it since (MET-18)
    const userIds = [
      ...new Set([change.createdBy, change.updatedBy ?? NO_AUTHOR]),
    ].filter((id) => id !== NO_AUTHOR);
    if (userIds.length === 0) return;
    await this.client.dispatchNotification({
      recipients: { userIds },
      templateKey: "admin_alert",
      variables: {
        title: "Planned setting change not applied",
        body: `The change of "${change.key}" to ${shown(change.newValue)}, planned for ${announcedInstant(change.dueAt)}, was not applied. ${reason}`,
      },
      metadata: { source: "configuration" },
      actorId: null,
      // A pass that sends it again reaches each person once
      eventId: `scheduled-change:${change.id}`,
    });
  }
}
