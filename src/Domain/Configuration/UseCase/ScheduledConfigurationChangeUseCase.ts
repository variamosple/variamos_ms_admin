import { TOP_PERMISSION } from "#src/Domain/AccessControl/AccessHierarchyUseCase.js";
import type { IAccessHierarchyRepository } from "#src/Domain/AccessControl/IAccessHierarchyRepository.js";
import { isSecuritySetting } from "#src/Domain/AccessControl/ProtectedRoles.js";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import { refusalOfConfigurationValue } from "../Entity/AppliedConfigurationKeys.js";
import type { ConfigurationValue } from "../Entity/Configuration.js";
import {
  canScheduleConfiguration,
  decisionAtDueDate,
  refusalOfDueDate,
  type ScheduledChangeOutcome,
  type ScheduledConfigurationChange,
  sameConfigurationValue,
} from "../Entity/ScheduledConfigurationChange.js";
import type {
  IScheduledConfigurationChangeRepository,
  PlannedChange,
} from "../Repository/IScheduledConfigurationChangeRepository.js";
import type { IScheduledChangeNotifier } from "../Service/IScheduledChangeNotifier.js";
import type { ConfigurationUseCase } from "./ConfigurationUseCase.js";

export interface ScheduleConfigurationChangeRequest {
  key: string;
  // Missing when the body has none: plan refuses it
  value: ConfigurationValue | undefined;
  /** An ISO 8601 instant. */
  dueAt: string;
  operatorId: string;
}

export interface RescheduleConfigurationChangeRequest {
  id: number;
  value: ConfigurationValue | undefined;
  dueAt: string;
  operatorId: string;
}

export interface CancelConfigurationChangeRequest {
  id: number;
  operatorId: string;
}

/** Resolved changes stay listed this long, so that a refusal is seen. */
export const RESOLVED_CHANGES_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

const APPLY_TRANSACTION = "applyScheduledConfigurationChange";

// Failures that a later pass may not meet: the change stays planned
const TRANSIENT_ERRORS: ReadonlySet<string> = new Set([
  DomainErrorCodes.SYSTEM_ERROR,
  DomainErrorCodes.UNAVAILABLE,
]);

const NO_LONGER_PLANNED = "This change is no longer planned.";

/** The permission the planned change routes ask for. */
const SETTINGS_PERMISSION = "configurations::update";
const AUTHOR_REFUSED = "The author can no longer change settings.";

const journalValues = (change: ScheduledConfigurationChange) => ({
  key: change.key,
  value: change.newValue,
  dueAt: change.dueAt.toISOString(),
});

/** What the planned setting changes read, apply and announce. */
export interface ScheduledConfigurationChangeUseCaseDependencies {
  changes: IScheduledConfigurationChangeRepository;
  configurations: Pick<
    ConfigurationUseCase,
    "queryByKey" | "updateConfiguration"
  >;
  journal: IActivityJournal;
  notifier: IScheduledChangeNotifier;
  /** The rights of the author, read again when the change is due. */
  authors: Pick<IAccessHierarchyRepository, "getAccountPermissions">;
  now?: () => Date;
}

/**
 * Changes of the settings users notice, planned for a later date (EV-115
 * lot B). A change is checked as a save would be when it is planned, then
 * applied through the configuration use case, under the name of whoever
 * planned it last, when it is due.
 */
export class ScheduledConfigurationChangeUseCase {
  private readonly changes: IScheduledConfigurationChangeRepository;
  private readonly configurations: Pick<
    ConfigurationUseCase,
    "queryByKey" | "updateConfiguration"
  >;
  private readonly journal: IActivityJournal;
  private readonly notifier: IScheduledChangeNotifier;
  private readonly authors: Pick<
    IAccessHierarchyRepository,
    "getAccountPermissions"
  >;
  private readonly now: () => Date;

  public constructor(
    dependencies: ScheduledConfigurationChangeUseCaseDependencies,
  ) {
    const {
      changes,
      configurations,
      journal,
      notifier,
      authors,
      now = () => new Date(),
    } = dependencies;
    this.changes = changes;
    this.configurations = configurations;
    this.journal = journal;
    this.notifier = notifier;
    this.authors = authors;
    this.now = now;
  }

  public async list(
    transactionId: string,
  ): Promise<ResponseModel<ScheduledConfigurationChange[]>> {
    const since = new Date(this.now().getTime() - RESOLVED_CHANGES_SHOWN_MS);
    return new ResponseModel<ScheduledConfigurationChange[]>(
      transactionId,
    ).withResponse(await this.changes.list(since));
  }

  public schedule(
    request: RequestModel<ScheduleConfigurationChangeRequest>,
  ): Promise<ResponseModel<ScheduledConfigurationChange>> {
    const data = request.data;
    return withJournal(
      this.journal,
      {
        actorId: data?.operatorId,
        action: "configuration.schedule",
        entityType: "configuration",
        entityId: data?.key,
        after: data ? { value: data.value, dueAt: data.dueAt } : null,
        transactionId: request.transactionId,
      },
      async () => {
        const response = new ResponseModel<ScheduledConfigurationChange>(
          request.transactionId,
        );
        if (!data) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "Request data is required.",
          );
        }
        const planned = await this.plan(response, data);
        if (!planned) return response;
        const created = await this.changes.create({
          ...planned,
          key: data.key,
          createdBy: data.operatorId,
        });
        return created
          ? response.withResponse(created)
          : response.withError(
              DomainErrorCodes.DUPLICATE_ENTITY,
              "A change of this setting is already planned: edit or cancel it.",
            );
      },
      (response) =>
        response.data
          ? { after: { id: response.data.id, ...journalValues(response.data) } }
          : {},
    );
  }

  public reschedule(
    request: RequestModel<RescheduleConfigurationChangeRequest>,
  ): Promise<ResponseModel<ScheduledConfigurationChange>> {
    const data = request.data;
    let before: ScheduledConfigurationChange | undefined;
    return withJournal(
      this.journal,
      {
        actorId: data?.operatorId,
        action: "configuration.schedule.update",
        entityType: "scheduled_configuration_change",
        entityId: data?.id,
        after: data ? { value: data.value, dueAt: data.dueAt } : null,
        transactionId: request.transactionId,
      },
      async () => {
        const response = new ResponseModel<ScheduledConfigurationChange>(
          request.transactionId,
        );
        if (!data) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "Request data is required.",
          );
        }
        before = (await this.changes.findById(data.id)) ?? undefined;
        if (!before) return this.notFound(response);
        if (before.status !== "scheduled") {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            NO_LONGER_PLANNED,
          );
        }
        // Planned again from the setting as it now is
        const planned = await this.plan(response, { ...data, key: before.key });
        if (!planned) return response;
        const updated = await this.changes.reschedule(data.id, {
          ...planned,
          updatedBy: data.operatorId,
        });
        return updated
          ? response.withResponse(updated)
          : response.withError(
              DomainErrorCodes.INVALID_INPUT,
              NO_LONGER_PLANNED,
            );
      },
      (response) =>
        response.data && before
          ? {
              before: journalValues(before),
              after: journalValues(response.data),
            }
          : {},
    );
  }

  public cancel(
    request: RequestModel<CancelConfigurationChangeRequest>,
  ): Promise<ResponseModel<ScheduledConfigurationChange>> {
    const data = request.data;
    return withJournal(
      this.journal,
      {
        actorId: data?.operatorId,
        action: "configuration.schedule.cancel",
        entityType: "scheduled_configuration_change",
        entityId: data?.id,
        transactionId: request.transactionId,
      },
      async () => {
        const response = new ResponseModel<ScheduledConfigurationChange>(
          request.transactionId,
        );
        if (!data) {
          return response.withError(
            DomainErrorCodes.INVALID_INPUT,
            "Request data is required.",
          );
        }
        const cancelled = await this.changes.cancel(data.id, data.operatorId);
        if (cancelled) return response.withResponse(cancelled);
        return (await this.changes.findById(data.id))
          ? response.withError(
              DomainErrorCodes.INVALID_INPUT,
              NO_LONGER_PLANNED,
            )
          : this.notFound(response);
      },
      (response) =>
        response.data ? { before: journalValues(response.data) } : {},
    );
  }

  /**
   * Applies the changes that are due, called every minute by the
   * background jobs. A change missed while the service was stopped is
   * applied at the next pass; the journal keeps the real time.
   */
  public applyDue(): Promise<number> {
    return this.changes.resolveDue(this.now(), (change, scope) =>
      this.resolve(change, scope),
    );
  }

  /**
   * The outcome of a due change. The value, the journal and the outcome
   * are written in the transaction that holds the change (INF-06); the
   * author is told once it is committed, so that a rolled back pass does
   * not announce a refusal that is not recorded.
   */
  private async resolve(
    change: ScheduledConfigurationChange,
    scope: TransactionScope,
  ): Promise<ScheduledChangeOutcome> {
    const current = await this.configurations.queryByKey(
      new RequestModel(APPLY_TRANSACTION, change.key),
    );
    let outcome: ScheduledChangeOutcome;
    if (current.errorCode === DomainErrorCodes.ENTITY_NOT_FOUND) {
      outcome = { status: "refused", reason: "The setting no longer exists." };
    } else if (current.errorCode || !current.data) {
      throw new Error(current.message || "The setting could not be read.");
    } else {
      const decision = decisionAtDueDate(change, current.data);
      if (decision !== "apply") outcome = decision;
      else
        outcome =
          (await this.authorRefusal(change)) ??
          (await this.apply(change, scope));
    }

    await this.journal.record(
      {
        actorId: null,
        action: "configuration.schedule.apply",
        entityType: "scheduled_configuration_change",
        entityId: String(change.id),
        outcome: outcome.status === "applied" ? "success" : "failed",
        errorCode: outcome.status === "applied" ? null : outcome.status,
        before: null,
        after: { ...journalValues(change), reason: outcome.reason },
        transactionId: APPLY_TRANSACTION,
      },
      scope,
    );
    if (outcome.status !== "applied") {
      // The notifier logs its own failures; the outcome stays recorded
      scope.afterCommit(() =>
        this.notifier.notifyNotApplied(
          change,
          outcome.reason ?? outcome.status,
        ),
      );
    }
    return outcome;
  }

  /**
   * FEB-23: a change is applied under the name of its author, maybe weeks
   * after it was planned. The author, and whoever moved it since, must
   * still be able to make it: an open account with the permission of the
   * routes, and the top level for a security setting (AUTH-22).
   */
  private async authorRefusal(
    change: ScheduledConfigurationChange,
  ): Promise<ScheduledChangeOutcome | null> {
    const authors = new Set([change.createdBy, change.updatedBy ?? ""]);
    authors.delete("");
    for (const id of authors) {
      const account = await this.authors.getAccountPermissions(id);
      const holds = (permission: string) =>
        account?.permissions.includes(permission) ?? false;
      const allowed =
        account?.isActive === true &&
        holds(SETTINGS_PERMISSION) &&
        (!isSecuritySetting(change.key) || holds(TOP_PERMISSION));
      if (!allowed) return { status: "refused", reason: AUTHOR_REFUSED };
    }
    return null;
  }

  /**
   * Saves the planned value in the transaction of the change, under the
   * name of whoever planned it last: the author of a moved change is the
   * one who moved it (MET-18), and was checked by authorRefusal.
   */
  private async apply(
    change: ScheduledConfigurationChange,
    scope: TransactionScope,
  ): Promise<ScheduledChangeOutcome> {
    const saved = await this.configurations.updateConfiguration(
      new RequestModel(APPLY_TRANSACTION, {
        key: change.key,
        value: change.newValue,
        operatorId: change.updatedBy ?? change.createdBy,
      }),
      scope,
    );
    if (!saved.errorCode) return { status: "applied", reason: null };
    if (TRANSIENT_ERRORS.has(String(saved.errorCode))) {
      throw new Error(saved.message || "The setting could not be saved.");
    }
    return {
      status: "refused",
      reason: saved.message || "The setting refused the value.",
    };
  }

  /**
   * Checks a planned value and date as a save would; answers the change to
   * record, or null with the refusal set on the response.
   */
  private async plan(
    response: ResponseModel<ScheduledConfigurationChange>,
    data: {
      key: string;
      value: ConfigurationValue | undefined;
      dueAt: string;
      operatorId: string;
    },
  ): Promise<PlannedChange | null> {
    const refuse = (code: DomainErrorCodes, message: string) => {
      response.withError(code, message);
      return null;
    };
    if (data.value === undefined || data.value === null) {
      return refuse(DomainErrorCodes.INVALID_INPUT, "A value is required.");
    }
    if (!canScheduleConfiguration(data.key)) {
      return refuse(
        DomainErrorCodes.INVALID_INPUT,
        "Only the settings users notice can be changed at a later date.",
      );
    }
    const dueAt = new Date(data.dueAt);
    const dateRefusal = refusalOfDueDate(dueAt, this.now());
    if (dateRefusal) return refuse(DomainErrorCodes.INVALID_INPUT, dateRefusal);

    const current = await this.configurations.queryByKey(
      new RequestModel(response.transactionId, data.key),
    );
    if (current.errorCode || !current.data) {
      return refuse(
        current.errorCode || DomainErrorCodes.ENTITY_NOT_FOUND,
        current.message || `Configuration with key '${data.key}' not found.`,
      );
    }
    const configuration = current.data;
    if (configuration.requiresMfa) {
      return refuse(
        DomainErrorCodes.MFA_REQUIRED,
        `Updating configuration '${data.key}' requires MFA validation.`,
      );
    }
    const valueRefusal = refusalOfConfigurationValue(data.key, data.value);
    if (valueRefusal)
      return refuse(DomainErrorCodes.INVALID_INPUT, valueRefusal);

    const previousValue = configuration.value;
    const baseUpdatedAt = configuration.updatedAt ?? null;
    if (sameConfigurationValue(previousValue, data.value)) {
      return refuse(
        DomainErrorCodes.INVALID_INPUT,
        "The setting already has this value.",
      );
    }
    // The checks of a save (type, read-only, secret mask)
    try {
      configuration.checkNewValue(data.value);
    } catch (e) {
      return refuse(DomainErrorCodes.INVALID_INPUT, errorMessage(e));
    }
    return { previousValue, newValue: data.value, baseUpdatedAt, dueAt };
  }

  private notFound(
    response: ResponseModel<ScheduledConfigurationChange>,
  ): ResponseModel<ScheduledConfigurationChange> {
    return response.withError(
      DomainErrorCodes.ENTITY_NOT_FOUND,
      "This planned change does not exist.",
    );
  }
}
