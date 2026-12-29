import { mock } from "vitest-mock-extended";
import type { ProtectedRoles } from "#src/Domain/AccessControl/ProtectedRoles.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { AccessEntry } from "./AccessEntry.js";
import type { ActivityEntry } from "./ActivityEntry.js";
import type { IAccessJournal } from "./IAccessJournal.js";
import type { IActivityJournal } from "./IActivityJournal.js";
import { SecurityAlertPolicy } from "./SecurityAlertPolicy.js";
import {
  type INewDeviceWatcher,
  type ISecurityAlertNotifier,
  type ISecurityAlertRecipients,
  SecurityAlertDetector,
  watchedAccessJournal,
  watchedActivityJournal,
} from "./SecurityAlerts.js";

const MINUTE_MS = 60 * 1000;
const RECIPIENTS = [{ userId: "top-1", email: "top@example.com" }];

const failedSignIn = (overrides: Partial<AccessEntry> = {}): AccessEntry => ({
  event: "sign-in",
  outcome: "failed",
  reason: "wrong-password",
  userId: "user-1",
  ip: "203.0.113.7",
  method: "POST",
  path: "/auth/sign-in",
  statusCode: 401,
  ...overrides,
});

const operation = (overrides: Partial<ActivityEntry> = {}): ActivityEntry => ({
  actorId: "admin-1",
  action: "user.delete",
  entityType: "user",
  entityId: "u",
  outcome: "success",
  errorCode: null,
  before: null,
  after: null,
  transactionId: null,
  ...overrides,
});

function setup(
  policy = SecurityAlertPolicy.DEFAULT,
  newDevices?: INewDeviceWatcher,
  protectedRoles?: () => Promise<ProtectedRoles>,
) {
  let now = Date.parse("2026-10-26T10:00:00Z");
  const recipients = mock<ISecurityAlertRecipients>();
  recipients.list.mockResolvedValue(RECIPIENTS);
  const notifier = mock<ISecurityAlertNotifier>();
  notifier.notify.mockResolvedValue(2);
  const journal = mock<IActivityJournal>();
  const logger = mock<ILogger>();
  const detector = new SecurityAlertDetector({
    policyProvider: { getPolicy: async () => policy },
    recipients,
    notifier,
    journal,
    logger,
    newDevices,
    protectedRoles,
    now: () => now,
  });
  const advance = (ms: number) => {
    now += ms;
  };
  const rules = () => notifier.notify.mock.calls.map(([, alert]) => alert);
  return { detector, recipients, notifier, journal, logger, advance, rules };
}

describe("SecurityAlertDetector, failed sign-ins", () => {
  it("raises an alert at the threshold, for the account and the address", async () => {
    const { detector, notifier, rules } = setup();

    for (let i = 0; i < 9; i++) await detector.observeAccess(failedSignIn());
    expect(notifier.notify).not.toHaveBeenCalled();

    await detector.observeAccess(failedSignIn());
    expect(rules().map(({ rule, target }) => [rule, target])).toEqual([
      ["failed-sign-ins", "account:user-1"],
      ["failed-sign-ins", "address:203.0.113.7"],
    ]);
    expect(notifier.notify.mock.calls[0]?.[0]).toEqual(RECIPIENTS);
    expect(rules()[1]?.body).toBe(
      "10 failed sign-ins in 15 minutes for address 203.0.113.7.",
    );
  });

  it("counts an unknown account by its address only", async () => {
    const { detector, rules } = setup();

    for (let i = 0; i < 10; i++) {
      await detector.observeAccess(failedSignIn({ userId: null }));
    }

    expect(rules().map(({ target }) => target)).toEqual([
      "address:203.0.113.7",
    ]);
  });

  it("forgets the failures older than the window", async () => {
    const { detector, notifier, advance } = setup();

    for (let i = 0; i < 9; i++) await detector.observeAccess(failedSignIn());
    advance(15 * MINUTE_MS);
    await detector.observeAccess(failedSignIn());

    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("sends the same alert once per cooldown", async () => {
    const { detector, rules, advance } = setup();
    const ten = async () => {
      for (let i = 0; i < 10; i++) {
        await detector.observeAccess(failedSignIn({ ip: null }));
      }
    };

    await ten();
    await ten();
    expect(rules()).toHaveLength(1);

    advance(60 * MINUTE_MS);
    await ten();
    expect(rules()).toHaveLength(2);
  });

  it("ignores the events that are not sign-ins", async () => {
    const { detector, notifier } = setup();

    for (let i = 0; i < 20; i++) {
      await detector.observeAccess(failedSignIn({ event: "access.refused" }));
    }

    expect(notifier.notify).not.toHaveBeenCalled();
  });
});

describe("SecurityAlertDetector, new devices", () => {
  it("hands a completed sign-in with its device to the new-device alert, with the scope", async () => {
    const observe = vi.fn().mockResolvedValue(undefined);
    const { detector, notifier } = setup(
      SecurityAlertPolicy.fromConfiguration({ newDeviceScope: "everyone" }),
      { observe },
    );
    const signIn = failedSignIn({
      outcome: "success",
      reason: null,
      device: { id: "device-1", userAgent: null },
    });

    await detector.observeAccess(signIn);

    expect(observe).toHaveBeenCalledWith(
      signIn,
      "everyone",
      expect.any(Number),
    );
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("does not look at a sign-in without a device, nor a failed one", async () => {
    const observe = vi.fn().mockResolvedValue(undefined);
    const { detector } = setup(undefined, { observe });

    await detector.observeAccess(
      failedSignIn({ outcome: "success", reason: "mfa_required" }),
    );
    await detector.observeAccess(
      failedSignIn({ device: { id: "device-1", userAgent: null } }),
    );

    expect(observe).not.toHaveBeenCalled();
  });

  it("logs a failure of the new-device alert, without throwing", async () => {
    const observe = vi.fn().mockRejectedValue(new Error("down"));
    const { detector, logger } = setup(undefined, { observe });

    await expect(
      detector.observeAccess(
        failedSignIn({
          outcome: "success",
          reason: null,
          device: { id: "device-1", userAgent: null },
        }),
      ),
    ).resolves.toBeUndefined();
    expect(logger.err).toHaveBeenCalledWith(
      "[SECURITY ALERTS] Failed to observe access event: Error",
    );
  });
});

describe("SecurityAlertDetector, mass operations", () => {
  it("raises an alert at the threshold for one administrator", async () => {
    const { detector, rules } = setup();

    for (let i = 0; i < 19; i++) await detector.observeActivity(operation());
    await detector.observeActivity(operation({ actorId: "admin-2" }));
    expect(rules()).toHaveLength(0);

    await detector.observeActivity(operation());
    expect(rules().map(({ rule, target }) => [rule, target])).toEqual([
      ["mass-operations", "administrator:admin-1"],
    ]);
  });

  it("counts neither failed operations nor operations without an actor", async () => {
    const { detector, notifier } = setup();

    for (let i = 0; i < 20; i++) {
      await detector.observeActivity(operation({ outcome: "failed" }));
      await detector.observeActivity(operation({ actorId: null }));
    }

    expect(notifier.notify).not.toHaveBeenCalled();
  });
});

// EV-144 lot 2: each change of what accounts can do warns the top, at once
describe("SecurityAlertDetector, sensitive changes", () => {
  const PROTECTED = async () => ({ guestRoleId: 6, signUpRoleIds: [2, 3] });
  const sensitive = () =>
    setup(SecurityAlertPolicy.DEFAULT, undefined, PROTECTED);

  it.each([
    [
      operation({
        action: "permission.update",
        entityType: "permission",
        entityId: "12",
        before: { name: "users::query" },
        after: { name: "users::delete" },
      }),
      "permission:12",
      "Permission renamed",
      "Administrator admin-1 renamed the permission users::query to users::delete.",
    ],
    [
      operation({
        action: "permission.delete",
        entityType: "permission",
        entityId: "12",
        before: { name: "users::query" },
      }),
      "permission:12",
      "Permission deleted",
      "Administrator admin-1 deleted the permission users::query.",
    ],
    [
      operation({
        action: "configuration.update",
        entityType: "configuration",
        entityId: "security.lockout.max_attempts",
      }),
      "setting:security.lockout.max_attempts",
      "Security setting changed",
      "Administrator admin-1 changed the security setting security.lockout.max_attempts.",
    ],
    [
      operation({
        action: "configuration.create",
        entityType: "configuration",
        entityId: "security.extra",
      }),
      "setting:security.extra",
      "Security setting changed",
      "Administrator admin-1 changed the security setting security.extra.",
    ],
    [
      operation({
        actorId: null,
        action: "configuration.schedule.apply",
        entityType: "scheduled_configuration_change",
        entityId: "7",
        after: { key: "security.alerts.new_device.scope", value: "off" },
      }),
      "setting:security.alerts.new_device.scope",
      "Security setting changed",
      "The system changed the security setting security.alerts.new_device.scope.",
    ],
    [
      operation({
        action: "role.permission.assign",
        entityType: "role",
        entityId: "6",
        after: { permissionId: 11 },
      }),
      "role:6",
      "Permission added to a protected role",
      "Administrator admin-1 added the permission 11 to the role 6, given to guests or to new accounts.",
    ],
    [
      operation({
        action: "role.permission.assign",
        entityType: "role",
        entityId: "3",
        after: { permissionId: 11 },
      }),
      "role:3",
      "Permission added to a protected role",
      "Administrator admin-1 added the permission 11 to the role 3, given to guests or to new accounts.",
    ],
  ])("alerts on %j", async (entry, target, title, body) => {
    const { detector, rules, journal } = sensitive();

    await detector.observeActivity(entry);

    expect(rules()).toEqual([
      { rule: "sensitive-change", target, title, body },
    ]);
    expect(journal.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "security.alert", entityId: target }),
    );
  });

  it.each([
    operation({ action: "configuration.update", entityId: "site.name" }),
    operation({
      actorId: null,
      action: "configuration.schedule.apply",
      entityId: "7",
      after: { key: "site.name" },
    }),
    operation({
      action: "configuration.schedule",
      entityId: "security.lockout.max_attempts",
    }),
    operation({
      action: "role.permission.assign",
      entityId: "4",
      after: { permissionId: 11 },
    }),
    operation({ action: "role.permission.remove", entityId: "6" }),
    operation({ action: "permission.create", entityId: "12" }),
    operation({ action: "permission.update", outcome: "failed" }),
    operation({
      action: "configuration.update",
      entityId: "security.lockout.max_attempts",
      outcome: "failed",
    }),
  ])("does not alert on %j", async (entry) => {
    const { detector, notifier } = sensitive();

    await detector.observeActivity(entry);

    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("alerts on each one, without cooldown", async () => {
    const { detector, notifier } = sensitive();
    const rename = operation({ action: "permission.update", entityId: "12" });

    await detector.observeActivity(rename);
    await detector.observeActivity(rename);

    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it("names an unknown permission name with a question mark", async () => {
    const { detector, rules } = sensitive();

    await detector.observeActivity(
      operation({ action: "permission.delete", entityId: "12" }),
    );

    expect(rules()[0]?.body).toBe(
      "Administrator admin-1 deleted the permission ?.",
    );
  });

  it("does not alert on a role addition when the roles are not known", async () => {
    const { detector, notifier } = setup();

    await detector.observeActivity(
      operation({ action: "role.permission.assign", entityId: "6" }),
    );

    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("still counts the operation for the mass operations rule", async () => {
    const { detector, rules } = sensitive();
    const rename = operation({ action: "permission.update", entityId: "12" });

    for (let i = 0; i < 20; i++) await detector.observeActivity(rename);

    expect(
      rules().filter(({ rule }) => rule === "mass-operations"),
    ).toHaveLength(1);
  });

  it("logs a failure to read the protected roles, without throwing", async () => {
    const { detector, logger, notifier } = setup(
      SecurityAlertPolicy.DEFAULT,
      undefined,
      async () => {
        throw new Error("database down");
      },
    );

    await detector.observeActivity(
      operation({ action: "role.permission.assign", entityId: "6" }),
    );

    expect(notifier.notify).not.toHaveBeenCalled();
    expect(logger.err).toHaveBeenCalledWith(
      "[SECURITY ALERTS] Failed to observe access event: Error",
    );
  });
});

describe("SecurityAlertDetector, delivery", () => {
  const raiseOne = async (detector: SecurityAlertDetector) => {
    for (let i = 0; i < 10; i++) {
      await detector.observeAccess(failedSignIn({ ip: null }));
    }
  };

  it("records the alert in the activity journal, as a warning", async () => {
    const { detector, journal } = setup();

    await raiseOne(detector);

    expect(journal.record).toHaveBeenCalledExactlyOnceWith({
      actorId: null,
      action: "security.alert",
      entityType: "security-alert",
      entityId: "account:user-1",
      outcome: "warning",
      errorCode: null,
      before: null,
      after: {
        rule: "failed-sign-ins",
        title: "Repeated failed sign-ins",
        body: "10 failed sign-ins in 15 minutes for account user-1.",
        count: 10,
        windowMinutes: 15,
        account: "user-1",
        address: null,
      },
      transactionId: null,
    });
  });

  it("names the account and the address of the failure, never what was typed", async () => {
    const { detector, journal } = setup();

    for (let i = 0; i < 9; i++) {
      await detector.observeAccess(failedSignIn({ ip: "198.51.100.1" }));
    }
    await detector.observeAccess(failedSignIn({ ip: "198.51.100.2" }));
    for (let i = 0; i < 9; i++) {
      await detector.observeAccess(failedSignIn({ ip: "198.51.100.2" }));
    }

    const lines = journal.record.mock.calls.map(([line]) => [
      line.entityId,
      line.after,
    ]);
    expect(lines).toEqual([
      [
        "account:user-1",
        expect.objectContaining({
          count: 10,
          account: "user-1",
          address: "198.51.100.2",
        }),
      ],
      [
        "address:198.51.100.2",
        expect.objectContaining({
          count: 10,
          account: "user-1",
          address: "198.51.100.2",
        }),
      ],
    ]);
  });

  it("names no account for an unknown one", async () => {
    const { detector, journal } = setup();

    for (let i = 0; i < 10; i++) {
      await detector.observeAccess(failedSignIn({ userId: null }));
    }

    expect(journal.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        entityId: "address:203.0.113.7",
        after: expect.objectContaining({
          account: null,
          address: "203.0.113.7",
        }),
      }),
    );
  });

  it("writes one line per cooldown, then another", async () => {
    const { detector, journal, advance } = setup();

    await raiseOne(detector);
    await raiseOne(detector);
    expect(journal.record).toHaveBeenCalledOnce();

    advance(60 * MINUTE_MS);
    await raiseOne(detector);
    expect(journal.record).toHaveBeenCalledTimes(2);
  });

  it("writes one line while the delivery is tried again", async () => {
    const { detector, recipients, notifier, journal, advance } = setup();
    recipients.list.mockResolvedValueOnce([]);
    notifier.notify.mockResolvedValueOnce(0);

    await raiseOne(detector);
    await detector.observeAccess(failedSignIn({ ip: null }));
    await detector.observeAccess(failedSignIn({ ip: null }));
    expect(notifier.notify).toHaveBeenCalledTimes(2);
    expect(journal.record).toHaveBeenCalledOnce();

    // Still within the cooldown of the line, one minute before its end
    advance(59 * MINUTE_MS);
    for (let i = 0; i < 10; i++) {
      await detector.observeAccess(failedSignIn({ ip: null }));
    }
    expect(journal.record).toHaveBeenCalledOnce();
  });

  it("sends the alert when the journal cannot record it", async () => {
    const { detector, journal, notifier, logger } = setup();
    journal.record.mockRejectedValue(new Error("journal down"));

    await raiseOne(detector);

    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(logger.err).toHaveBeenCalledExactlyOnceWith(
      "[SECURITY ALERTS] Failed to observe access event: Error",
    );
  });

  it("writes each sensitive change, without cooldown", async () => {
    const { detector, journal } = setup();
    const renamed = operation({
      action: "permission.update",
      entityId: "5",
      before: { name: "a::b" },
      after: { name: "a::c" },
    });

    await detector.observeActivity(renamed);
    await detector.observeActivity(renamed);

    expect(journal.record).toHaveBeenCalledTimes(2);
    expect(journal.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outcome: "warning",
        after: {
          rule: "sensitive-change",
          title: "Permission renamed",
          body: "Administrator admin-1 renamed the permission a::b to a::c.",
        },
      }),
    );
  });

  it("keeps the alert in the journal when nobody can receive it", async () => {
    const { detector, recipients, notifier, journal, logger } = setup();
    recipients.list.mockResolvedValue([]);

    await raiseOne(detector);

    expect(journal.record).toHaveBeenCalledOnce();
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "[ALERT] failed-sign-ins: no recipient",
    );
  });

  it("raises again at the next event when nobody could receive it (MET-28)", async () => {
    const { detector, recipients, notifier } = setup();
    recipients.list.mockResolvedValueOnce([]);

    await raiseOne(detector);
    await detector.observeAccess(failedSignIn({ ip: null }));

    expect(notifier.notify).toHaveBeenCalledOnce();
  });

  it("raises again at the next event when no channel took it (MET-28)", async () => {
    const { detector, notifier } = setup();
    notifier.notify.mockResolvedValueOnce(0);

    await raiseOne(detector);
    await detector.observeAccess(failedSignIn({ ip: null }));
    await detector.observeAccess(failedSignIn({ ip: null }));

    // Taken the second time: the cooldown holds for the third
    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it("raises again at the next event when the delivery failed", async () => {
    const { detector, recipients, notifier } = setup();
    recipients.list.mockRejectedValueOnce(new Error("database down"));

    await raiseOne(detector);
    await detector.observeAccess(failedSignIn({ ip: null }));

    expect(notifier.notify).toHaveBeenCalledOnce();
  });

  it("never throws: a failure is logged", async () => {
    const { detector, recipients, logger } = setup();
    recipients.list.mockRejectedValue(new Error("database down"));

    await expect(raiseOne(detector)).resolves.toBeUndefined();
    expect(logger.err).toHaveBeenCalledWith(
      "[SECURITY ALERTS] Failed to observe access event: Error",
    );
  });
});

describe("watched journals", () => {
  it("record the access entry, then let the detector observe it", async () => {
    const journal = mock<IAccessJournal>();
    const order: string[] = [];
    journal.record.mockImplementation(async () => {
      order.push("record");
    });
    const observeAccess = vi.fn(async () => {
      order.push("observe");
    });

    const watched = watchedAccessJournal(journal, { observeAccess });
    await watched.record(failedSignIn());
    await watched.accountByEmail("a@example.com");

    expect(order).toEqual(["record", "observe"]);
    expect(journal.accountByEmail).toHaveBeenCalledWith("a@example.com");
  });

  it("record the activity entry, then let the detector observe it", async () => {
    const journal = mock<IActivityJournal>();
    const observeActivity = vi.fn(async () => {});

    await watchedActivityJournal(journal, { observeActivity }).record(
      operation(),
    );

    expect(journal.record).toHaveBeenCalledWith(operation());
    expect(observeActivity).toHaveBeenCalledWith(operation());
  });
});
