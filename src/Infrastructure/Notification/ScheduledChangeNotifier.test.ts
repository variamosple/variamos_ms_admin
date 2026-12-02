import { mock } from "vitest-mock-extended";
import type { ScheduledConfigurationChange } from "#src/Domain/Configuration/Entity/ScheduledConfigurationChange.js";
import type { NotificationClient } from "./NotificationClient.js";
import { ScheduledChangeNotifier } from "./ScheduledChangeNotifier.js";

const change = (
  createdBy: string,
  extra: Partial<ScheduledConfigurationChange> = {},
) =>
  ({
    id: 7,
    key: "security.password.min_length",
    newValue: 14,
    dueAt: new Date("2026-11-15T13:00:00Z"),
    createdBy,
    updatedBy: null,
    ...extra,
  }) as ScheduledConfigurationChange;

describe("ScheduledChangeNotifier (EV-115 lot B)", () => {
  it("tells the author why the change was not applied", async () => {
    const client = mock<NotificationClient>();
    client.dispatchNotification.mockResolvedValue();

    await new ScheduledChangeNotifier(client).notifyNotApplied(
      change("admin-1"),
      "The setting was changed after this change was planned; it was left as it was.",
    );

    expect(client.dispatchNotification).toHaveBeenCalledWith({
      recipients: { userIds: ["admin-1"] },
      templateKey: "admin_alert",
      variables: {
        title: "Planned setting change not applied",
        body: 'The change of "security.password.min_length" to 14, planned for 15 November 2026 at 13:00 UTC, was not applied. The setting was changed after this change was planned; it was left as it was.',
      },
      metadata: { source: "configuration" },
      actorId: null,
      eventId: "scheduled-change:7",
    });
  });

  it("tells whoever moved the change too, once each (MET-18)", async () => {
    const client = mock<NotificationClient>();
    client.dispatchNotification.mockResolvedValue();
    const notifier = new ScheduledChangeNotifier(client);

    await notifier.notifyNotApplied(
      change("admin-1", { updatedBy: "admin-2" }),
      "refused",
    );
    await notifier.notifyNotApplied(
      change("admin-1", { updatedBy: "admin-1" }),
      "refused",
    );
    await notifier.notifyNotApplied(
      change("system", { updatedBy: "admin-2" }),
      "refused",
    );

    expect(
      client.dispatchNotification.mock.calls.map(
        ([payload]) => payload.recipients.userIds,
      ),
    ).toEqual([["admin-1", "admin-2"], ["admin-1"], ["admin-2"]]);
  });

  it("quotes a long value cut, so that the service takes the text (NOT-04)", async () => {
    const client = mock<NotificationClient>();
    client.dispatchNotification.mockResolvedValue();

    await new ScheduledChangeNotifier(client).notifyNotApplied(
      change("admin-1", { newValue: "x".repeat(20_000) }),
      "refused",
    );

    const body = String(
      client.dispatchNotification.mock.calls[0]?.[0].variables.body,
    );
    expect(body).toContain(`"${"x".repeat(199)}…`);
    expect(body.length).toBeLessThan(400);
  });

  it("tells nobody about a change without an account behind it", async () => {
    const client = mock<NotificationClient>();

    await new ScheduledChangeNotifier(client).notifyNotApplied(
      change("system"),
      "refused",
    );

    expect(client.dispatchNotification).not.toHaveBeenCalled();
  });
});
