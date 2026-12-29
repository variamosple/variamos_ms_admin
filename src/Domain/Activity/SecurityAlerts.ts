import {
  isProtectedRole,
  isSecuritySetting,
  type ProtectedRoles,
} from "#src/Domain/AccessControl/ProtectedRoles.js";
import { safeErrorSummary } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { AccessEntry } from "./AccessEntry.js";
import type { ActivityEntry, ActivityValues } from "./ActivityEntry.js";
import type { IAccessJournal } from "./IAccessJournal.js";
import type { IActivityJournal } from "./IActivityJournal.js";
import type {
  NewDeviceScope,
  SecurityAlertPolicy,
} from "./SecurityAlertPolicy.js";
import type { ISecurityAlertPolicyProvider } from "./SecurityAlertPolicyService.js";

export interface SecurityAlert {
  rule: "failed-sign-ins" | "mass-operations" | "sensitive-change";
  /**
   * What the alert is about: "account:<id>", "address:<ip>",
   * "administrator:<id>", "permission:<id>", "role:<id>" or "setting:<key>".
   */
  target: string;
  title: string;
  body: string;
  /** Written in the journal line only: the notifier sends title and body. */
  details?: ActivityValues;
}

export interface SecurityAlertRecipient {
  userId: string;
  email: string | null;
}

/** The accounts that receive the alerts. */
export interface ISecurityAlertRecipients {
  list(): Promise<SecurityAlertRecipient[]>;
}

/** Delivers an alert to its recipients, by every channel it has. */
export interface ISecurityAlertNotifier {
  /** The number of channels that took the alert (MET-28). */
  notify(
    recipients: SecurityAlertRecipient[],
    alert: SecurityAlert,
  ): Promise<number>;
}

const SIGN_IN_EVENTS: ReadonlySet<AccessEntry["event"]> = new Set([
  "sign-in",
  "sign-in.mfa",
  "sign-in.google",
]);

// Above this many counted targets, the ones past every window are dropped
const SWEEP_ABOVE = 10_000;

const describeTarget = (target: string) => {
  const [kind, ...rest] = target.split(":");
  return `${kind} ${rest.join(":")}`;
};

const PERMISSION_CHANGES: Readonly<Record<string, string>> = {
  "permission.update": "renamed",
  "permission.delete": "deleted",
};

const SETTING_CHANGES: ReadonlySet<string> = new Set([
  "configuration.update",
  "configuration.create",
]);

const nameIn = (values: Record<string, unknown> | null) =>
  typeof values?.name === "string" ? values.name : "?";

/** Looks at a completed sign-in for a new device (NewDeviceAlerts). */
export interface INewDeviceWatcher {
  observe(entry: AccessEntry, scope: NewDeviceScope, at: number): Promise<void>;
}

export interface SecurityAlertDetectorDependencies {
  policyProvider: ISecurityAlertPolicyProvider;
  recipients: ISecurityAlertRecipients;
  notifier: ISecurityAlertNotifier;
  journal: IActivityJournal;
  logger: ILogger;
  /** Completed sign-ins from a new device mail the account itself. */
  newDevices?: INewDeviceWatcher;
  /** The roles given to guests and new accounts, watched for additions. */
  protectedRoles?: () => Promise<ProtectedRoles>;
  now?: () => number;
}

/**
 * Watches the access and activity journals and raises the security alerts
 * of the policy (EV-88 lot D, T-24). Counts are kept in memory, like the
 * sign-in limits: the service runs as a single instance and a restart
 * starts them again. Observing never throws: a failure is logged.
 */
export class SecurityAlertDetector {
  private readonly events = new Map<string, number[]>();
  private readonly lastRaised = new Map<string, number>();
  // Apart from lastRaised: a delivery tried again writes no second line
  private readonly lastWritten = new Map<string, number>();

  private readonly policyProvider: ISecurityAlertPolicyProvider;
  private readonly recipients: ISecurityAlertRecipients;
  private readonly notifier: ISecurityAlertNotifier;
  private readonly journal: IActivityJournal;
  private readonly logger: ILogger;
  private readonly newDevices: INewDeviceWatcher | undefined;
  private readonly protectedRoles: (() => Promise<ProtectedRoles>) | undefined;
  private readonly now: () => number;

  public constructor(dependencies: SecurityAlertDetectorDependencies) {
    const {
      policyProvider,
      recipients,
      notifier,
      journal,
      logger,
      newDevices,
      protectedRoles,
      now = Date.now,
    } = dependencies;
    this.policyProvider = policyProvider;
    this.recipients = recipients;
    this.notifier = notifier;
    this.journal = journal;
    this.logger = logger;
    this.newDevices = newDevices;
    this.protectedRoles = protectedRoles;
    this.now = now;
  }

  public async observeAccess(entry: AccessEntry): Promise<void> {
    try {
      if (!SIGN_IN_EVENTS.has(entry.event)) return;
      const at = this.now();
      const policy = await this.policyProvider.getPolicy();
      if (entry.outcome === "failed") {
        const { max, windowMs } = policy.failedSignIns;
        const targets = [
          entry.userId && `account:${entry.userId}`,
          entry.ip && `address:${entry.ip}`,
        ].filter((target): target is string => Boolean(target));
        for (const target of targets) {
          const count = this.count(
            `failed-sign-ins|${target}`,
            windowMs,
            at,
            policy,
          );
          if (count >= max) {
            await this.raise(
              {
                rule: "failed-sign-ins",
                target,
                title: "Repeated failed sign-ins",
                body: `${count} failed sign-ins in ${windowMs / 60_000} minutes for ${describeTarget(target)}.`,
                // The account found, never the identifier typed; the address
                // of the failure that crossed the threshold
                details: {
                  count,
                  windowMinutes: windowMs / 60_000,
                  account: entry.userId,
                  address: entry.ip,
                },
              },
              policy.cooldownMs,
              at,
            );
          }
        }
      } else if (entry.device) {
        await this.newDevices?.observe(entry, policy.newDeviceScope, at);
      }
    } catch (error) {
      this.logger.err(
        `[SECURITY ALERTS] Failed to observe access event: ${safeErrorSummary(error)}`,
      );
    }
  }

  public async observeActivity(entry: ActivityEntry): Promise<void> {
    try {
      if (entry.outcome !== "success") return;
      const at = this.now();
      // Each one, without cooldown: it changes what accounts can do (EV-144
      // lot 2, AUTH-05, AUTH-21, AUTH-22, FEB-02)
      const sensitive = await this.sensitiveChange(entry);
      if (sensitive) await this.raise(sensitive, 0, at);
      if (!entry.actorId) return;
      const policy = await this.policyProvider.getPolicy();
      const { max, windowMs } = policy.massOperations;
      const target = `administrator:${entry.actorId}`;
      const count = this.count(
        `mass-operations|${target}`,
        windowMs,
        at,
        policy,
      );
      if (count >= max) {
        await this.raise(
          {
            rule: "mass-operations",
            target,
            title: "Many administration operations",
            body: `${describeTarget(target)} made ${count} administration operations in ${windowMs / 60_000} minutes.`,
          },
          policy.cooldownMs,
          at,
        );
      }
    } catch (error) {
      this.logger.err(
        `[SECURITY ALERTS] Failed to observe access event: ${safeErrorSummary(error)}`,
      );
    }
  }

  private async sensitiveChange(
    entry: ActivityEntry,
  ): Promise<SecurityAlert | null> {
    const who = entry.actorId ? `Administrator ${entry.actorId}` : "The system";
    const id = entry.entityId ?? "";
    const change = { rule: "sensitive-change" } as const;
    const verb = PERMISSION_CHANGES[entry.action];
    if (verb) {
      const renamed = verb === "renamed" ? ` to ${nameIn(entry.after)}` : "";
      return {
        ...change,
        target: `permission:${id}`,
        title: `Permission ${verb}`,
        body: `${who} ${verb} the permission ${nameIn(entry.before)}${renamed}.`,
      };
    }
    const key =
      entry.action === "configuration.schedule.apply"
        ? String(entry.after?.key ?? "")
        : id;
    if (
      (SETTING_CHANGES.has(entry.action) ||
        entry.action === "configuration.schedule.apply") &&
      isSecuritySetting(key)
    ) {
      return {
        ...change,
        target: `setting:${key}`,
        title: "Security setting changed",
        body: `${who} changed the security setting ${key}.`,
      };
    }
    if (
      entry.action === "role.permission.assign" &&
      this.protectedRoles &&
      isProtectedRole(await this.protectedRoles(), Number(id))
    ) {
      return {
        ...change,
        target: `role:${id}`,
        title: "Permission added to a protected role",
        body: `${who} added the permission ${String(entry.after?.permissionId)} to the role ${id}, given to guests or to new accounts.`,
      };
    }
    return null;
  }

  /** Adds an event and returns how many fall in the window. */
  private count(
    key: string,
    windowMs: number,
    at: number,
    policy: SecurityAlertPolicy,
  ): number {
    if (this.events.size > SWEEP_ABOVE) this.sweep(at, policy);
    const recent = (this.events.get(key) ?? []).filter(
      (time) => at - time < windowMs,
    );
    recent.push(at);
    this.events.set(key, recent);
    return recent.length;
  }

  /** Drops the targets whose events are past every window. */
  private sweep(at: number, policy: SecurityAlertPolicy): void {
    const horizon = Math.max(
      policy.failedSignIns.windowMs,
      policy.massOperations.windowMs,
    );
    for (const [key, times] of this.events) {
      const last = times.at(-1);
      if (last !== undefined && at - last >= horizon) this.events.delete(key);
    }
    for (const raised of [this.lastRaised, this.lastWritten]) {
      for (const [key, time] of raised) {
        if (at - time >= policy.cooldownMs) raised.delete(key);
      }
    }
  }

  /**
   * Once per cooldown for a rule and a target; journal first, then notify.
   * The cooldown is held while the alert goes out, and kept only when a
   * channel took it (MET-28): without a recipient, or when every channel
   * fails, the next event of the attack raises it again. The journal line
   * is written once per cooldown all the same (EV88-journal-warn).
   */
  private async raise(
    alert: SecurityAlert,
    cooldownMs: number,
    at: number,
  ): Promise<void> {
    const key = `${alert.rule}|${alert.target}`;
    const last = this.lastRaised.get(key);
    if (last !== undefined && at - last < cooldownMs) return;
    this.lastRaised.set(key, at);
    let taken = false;
    try {
      await this.writeOnce(key, alert, cooldownMs, at);
      taken = await this.delivered(alert);
    } finally {
      if (!taken) this.lastRaised.delete(key);
    }
  }

  /**
   * A "warning" line of the activity journal, once per cooldown for a rule
   * and a target. Its failure is logged and never holds the alert back.
   */
  private async writeOnce(
    key: string,
    alert: SecurityAlert,
    cooldownMs: number,
    at: number,
  ): Promise<void> {
    const last = this.lastWritten.get(key);
    if (last !== undefined && at - last < cooldownMs) return;
    this.lastWritten.set(key, at);
    try {
      await this.journal.record({
        actorId: null,
        action: "security.alert",
        entityType: "security-alert",
        entityId: alert.target,
        outcome: "warning",
        errorCode: null,
        before: null,
        after: {
          rule: alert.rule,
          title: alert.title,
          body: alert.body,
          ...alert.details,
        },
        transactionId: null,
      });
    } catch (error) {
      this.logger.err(
        `[SECURITY ALERTS] Failed to observe access event: ${safeErrorSummary(error)}`,
      );
    }
  }

  /** True when at least one channel took the alert. */
  private async delivered(alert: SecurityAlert): Promise<boolean> {
    const recipients = await this.recipients.list();
    if (recipients.length === 0) {
      this.logger.warn(`[ALERT] ${alert.rule}: no recipient`);
      return false;
    }
    return (await this.notifier.notify(recipients, alert)) > 0;
  }
}

/**
 * The access journal, watched by the detector. The entry is recorded first;
 * the detector runs after, without delaying the request.
 */
export function watchedAccessJournal(
  journal: IAccessJournal,
  detector: Pick<SecurityAlertDetector, "observeAccess">,
): IAccessJournal {
  return {
    record: async (entry) => {
      await journal.record(entry);
      void detector.observeAccess(entry);
    },
    accountByEmail: (email) => journal.accountByEmail(email),
  };
}

/** The activity journal, watched by the detector, like the access journal. */
export function watchedActivityJournal(
  journal: IActivityJournal,
  detector: Pick<SecurityAlertDetector, "observeActivity">,
): IActivityJournal {
  return {
    record: async (entry) => {
      await journal.record(entry);
      void detector.observeActivity(entry);
    },
  };
}
