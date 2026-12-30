import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { isBugComponent } from "#src/Domain/Bug/Entity/BugComponent.js";
import {
  canChangeStatus,
  isBugStatus,
} from "#src/Domain/Bug/Entity/BugStatus.js";
import type { BugRepositories } from "#src/Domain/Bug/Repository/BugRepositories.js";
import type { IBugScheduleProvider } from "#src/Domain/Bug/Service/BugScheduleService.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import { BugIssueSync, type Undoing } from "./BugIssueSync.js";
import {
  applyEdits,
  approvalNoteOf,
  invalidEdit,
  modifiedFieldsOf,
  type StatusChange,
  unknownStatusNoteOf,
} from "./bugApproval.js";
import { KeyedLock } from "./bugLock.js";

export interface BugLifecycleUseCaseDependencies {
  repositories: Pick<
    BugRepositories,
    "bugs" | "queries" | "attachments" | "notes"
  >;
  issueTrackerService: IIssueTrackerService;
  storageService: IStorageService;
  githubConfig: IBugTrackerConfig;
  tokenResolver: IGitHubTokenProvider;
  journal: IActivityJournal;
  logger: ILogger;
  schedule: Pick<IBugScheduleProvider, "getRejectedRetentionDays">;
}

export class BugLifecycleUseCase {
  private readonly repositories: Pick<
    BugRepositories,
    "bugs" | "queries" | "attachments" | "notes"
  >;
  private readonly storageService: IStorageService;
  private readonly issues: BugIssueSync;
  private readonly journal: IActivityJournal;
  private readonly logger: ILogger;
  private readonly schedule: Pick<
    IBugScheduleProvider,
    "getRejectedRetentionDays"
  >;
  private readonly bugLocks = new KeyedLock();

  public constructor(dependencies: BugLifecycleUseCaseDependencies) {
    const {
      repositories,
      issueTrackerService,
      storageService,
      githubConfig,
      tokenResolver,
      journal,
      logger,
      schedule,
    } = dependencies;
    this.repositories = repositories;
    this.storageService = storageService;
    this.issues = new BugIssueSync({
      githubConfig,
      tokenResolver,
      issueTrackerService,
    });
    this.journal = journal;
    this.logger = logger;
    this.schedule = schedule;
  }

  public updateStatus(
    request: RequestModel<StatusChange>,
  ): Promise<ResponseModel<Bug>> {
    const data = request.data;
    if (!data) {
      return new ResponseModel<Bug>(request.transactionId).withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }
    if (!data.id || !data.status) {
      return new ResponseModel<Bug>(request.transactionId).withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Bug ID and status are required.",
      );
    }

    return this.bugLocks.run(data.id, async () => {
      const bugResponse = await this.repositories.queries.findById(
        new RequestModel(request.transactionId, data.id),
      );
      if (!bugResponse.data) {
        return new ResponseModel<Bug>(request.transactionId).withErrorPromise(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Bug not found.",
        );
      }

      const bug = bugResponse.data;
      if (!canChangeStatus(bug.status, data.status)) {
        return new ResponseModel<Bug>(request.transactionId).withErrorPromise(
          DomainErrorCodes.INVALID_INPUT,
          `A bug cannot go from "${bug.status}" to "${data.status}".`,
        );
      }

      return withJournal(
        this.journal,
        {
          actorId: request.actorId ?? data.adminId,
          action: "bug.status.update",
          entityType: "bug",
          entityId: bug.id,
          before: { status: bug.status },
          after: { status: data.status },
          transactionId: request.transactionId,
        },
        () => this.changeStatus(request.transactionId, data, bug),
      );
    });
  }

  private async changeStatus(
    transactionId: string | undefined,
    data: StatusChange,
    bug: Bug,
  ): Promise<ResponseModel<Bug>> {
    const refuse = (message: string) =>
      new ResponseModel<Bug>(transactionId).withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        message,
      );
    const previousStatus = bug.status;

    const invalid = invalidEdit(data, bug);
    if (invalid) return refuse(invalid);
    // Checked by build() above
    const component =
      data.component && isBugComponent(data.component)
        ? data.component
        : undefined;
    const modifiedFields = modifiedFieldsOf(data, bug);
    applyEdits(bug, data, component);

    // Execute GitHub network calls outside the database FOR UPDATE transaction
    // so slow external requests never pin a DB connection or row lock. If the
    // short compare-and-swap transaction returns CONFLICT or fails, compensate
    // on GitHub via undoing.run.
    const undoing: Undoing = {};
    const issue = await this.issues.changeFor(
      bug,
      { from: previousStatus, to: data.status, comment: data.comment },
      undoing,
    );
    if (typeof issue === "string") return refuse(issue);

    const statusChange = {
      update: {
        id: data.id,
        status: data.status,
        comment: data.comment,
        adminId: data.adminId,
        gitIssueNumber: issue?.gitIssueNumber,
        githubHtmlUrl: issue?.githubHtmlUrl,
        title: data.title,
        description: data.description,
        priority: data.priority,
        category: data.category,
        component,
        githubRepo: data.githubRepo,
      },
      note: this.noteOf(previousStatus, data, modifiedFields),
    };
    const response = await this.repositories.bugs.changeStatus(
      new RequestModel(transactionId, { id: data.id, from: previousStatus }),
      async () => statusChange,
    );

    if (response.errorCode && undoing.run) {
      await this.undoOnGitHub(data.id, undoing.run);
    }
    return response;
  }

  // Only the approval, not a bug reopened later (EV-145, MET-09), and the
  // way out of a status stored outside the list, which names it
  private noteOf(
    previousStatus: string,
    data: StatusChange,
    modifiedFields: string[],
  ): string | undefined {
    if (!isBugStatus(previousStatus)) {
      return unknownStatusNoteOf(previousStatus, data.status);
    }
    return previousStatus === "pending" && data.status === "open"
      ? approvalNoteOf(modifiedFields, data.comment)
      : undefined;
  }

  // The status was not saved: GitHub goes back to what the database keeps
  private async undoOnGitHub(
    bugId: string,
    run: () => Promise<void>,
  ): Promise<void> {
    this.logger.err(
      `Bug ${bugId}: status not saved after its GitHub change; undoing it.`,
    );
    try {
      await run();
    } catch (error) {
      this.logger.err(
        `Bug ${bugId}: GitHub change not undone: ${errorMessage(error)}`,
      );
    }
  }

  public async rejectBug(
    request: RequestModel<{ id: string; adminId: string }>,
  ): Promise<ResponseModel<Bug>> {
    return await withJournal(
      this.journal,
      {
        actorId: request.actorId ?? request.data?.adminId,
        action: "bug.reject",
        entityType: "bug",
        entityId: request.data?.id,
        transactionId: request.transactionId,
      },
      () => this.applyRejectBug(request),
    );
  }

  private applyRejectBug(
    request: RequestModel<{ id: string; adminId: string }>,
  ): Promise<ResponseModel<Bug>> {
    return this.whenBugIs(
      request,
      "pending",
      "Only pending bugs can be rejected.",
      (data) =>
        this.repositories.bugs.rejectBug(
          new RequestModel(request.transactionId, {
            ...data,
            logComment: "Bug rejected.",
          }),
        ),
    );
  }

  public async restoreBug(
    request: RequestModel<{ id: string; adminId: string }>,
  ): Promise<ResponseModel<Bug>> {
    return await withJournal(
      this.journal,
      {
        actorId: request.actorId ?? request.data?.adminId,
        action: "bug.restore",
        entityType: "bug",
        entityId: request.data?.id,
        transactionId: request.transactionId,
      },
      () => this.applyRestoreBug(request),
    );
  }

  private applyRestoreBug(
    request: RequestModel<{ id: string; adminId: string }>,
  ): Promise<ResponseModel<Bug>> {
    return this.whenBugIs(
      request,
      "rejected",
      "Only rejected bugs can be restored.",
      (data) =>
        this.repositories.bugs.restoreBug(
          new RequestModel(request.transactionId, {
            ...data,
            logComment: "Bug restored.",
          }),
        ),
    );
  }

  /**
   * Applies `change` to the bug only when it exists and has the `required`
   * status; otherwise answers with the matching error.
   */
  private async whenBugIs(
    request: RequestModel<{ id: string; adminId: string }>,
    required: string,
    refusal: string,
    change: (data: {
      id: string;
      adminId: string;
    }) => Promise<ResponseModel<Bug>>,
  ): Promise<ResponseModel<Bug>> {
    const response = new ResponseModel<Bug>(request.transactionId);
    const data = request.data;
    if (!data) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }

    if (!data.id) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Bug ID is required.",
      );
    }

    const bugResponse = await this.repositories.queries.findById(
      new RequestModel(request.transactionId, data.id),
    );

    if (!bugResponse.data) {
      return response.withErrorPromise(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Local bug not found.",
      );
    }

    if (bugResponse.data.status !== required) {
      return response.withErrorPromise(DomainErrorCodes.INVALID_INPUT, refusal);
    }

    return change({ id: data.id, adminId: data.adminId });
  }

  /**
   * Purges the rejected bugs kept longer than the configured retention. A
   * bug that cannot be purged stops none of the others, and the pass fails
   * at its end, so that the background task counts it (ADM-N52). A
   * retention that cannot be read fails the pass before any deletion
   * (MET-14).
   */
  public async purgeExpiredRejectedBugs(): Promise<void> {
    const thresholdDate = new Date();
    thresholdDate.setDate(
      thresholdDate.getDate() -
        (await this.schedule.getRejectedRetentionDays()),
    );

    const transactionId = "purgeExpiredBugs";
    const expiredResponse =
      await this.repositories.queries.findExpiredRejectedBugs(
        new RequestModel(transactionId, thresholdDate),
      );
    if (expiredResponse.errorCode) {
      throw new Error(
        `Expired rejected bugs not read: ${expiredResponse.message ?? expiredResponse.errorCode}`,
      );
    }

    const expiredBugs = expiredResponse.data || [];
    if (expiredBugs.length === 0) return;
    this.logger.info(
      `Found ${expiredBugs.length} expired rejected bugs to purge.`,
    );

    let failed = 0;
    for (const bug of expiredBugs) {
      try {
        await this.purge(bug, transactionId);
      } catch (error) {
        failed += 1;
        this.logger.err(`Bug ${bug.id} not purged: ${errorMessage(error)}`);
      }
    }
    if (failed > 0) {
      throw new Error(
        `${failed} of ${expiredBugs.length} expired rejected bugs not purged`,
      );
    }
    this.logger.info("Expired rejected bugs purging complete.");
  }

  // The bug is marked purged, its stored files and the text first reported
  // deleted, and the purge logged. Database path updates join the active bug
  // status transaction via ambient transaction propagation.
  private async purge(bug: Bug, transactionId: string): Promise<void> {
    const updated = await this.repositories.bugs.changeStatus(
      new RequestModel(transactionId, { id: bug.id, from: "rejected" }),
      async () => {
        const hasAttachments = await this.purgeAttachments(bug, transactionId);
        return {
          update: {
            id: bug.id,
            status: "purged",
            adminId: "",
            clearOriginalReport: true,
            comment: hasAttachments
              ? "Bug status changed to purged. Physical attachments deleted due to retention policy."
              : "Bug status changed to purged. No attachments to delete.",
          },
          logAction: "purge",
        };
      },
    );
    if (updated.errorCode === DomainErrorCodes.CONFLICT) {
      this.logger.info(`Bug ${bug.id} no longer rejected: not purged.`);
      return;
    }
    if (updated.errorCode) {
      throw new Error(updated.message ?? `error ${updated.errorCode}`);
    }
  }

  /** Deletes the stored files of the bug and marks rows purged in the active transaction. */
  private async purgeAttachments(
    bug: Bug,
    transactionId: string,
  ): Promise<boolean> {
    let hasAttachments = false;
    const attachments = Array.isArray(bug.attachments) ? bug.attachments : [];
    for (const attachment of attachments) {
      if (!attachment.filePath || attachment.filePath === "/purged") continue;
      hasAttachments = true;
      await this.storageService.deleteFile(attachment.filePath);
      if (attachment.id !== undefined) {
        const res = await this.repositories.attachments.updateAttachmentPath(
          new RequestModel(transactionId, {
            id: attachment.id,
            filePath: "/purged",
          }),
        );
        if (res?.errorCode) {
          throw new Error(res.message ?? `error ${res.errorCode}`);
        }
      }
    }
    return hasAttachments;
  }
}
