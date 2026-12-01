import { literal, Op, type Transaction } from "sequelize";
import logger from "#src/common/logger.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugComponentValue } from "#src/Domain/Bug/Entity/BugComponent.js";
import type { BugPriorityValue } from "#src/Domain/Bug/Entity/BugPriority.js";
import type {
  BugDuplicateQuery,
  IBugRepository,
  StatusChangeWork,
} from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { INTERNAL_ERROR_MESSAGE } from "#src/Domain/Core/Error/InternalErrorMessage.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "../User/User.js";
import { BugModel } from "./Bug.js";
import { BugAttachmentModel } from "./BugAttachment.js";
import { BugLogModel } from "./BugLog.js";
import { BugNoteModel } from "./BugNote.js";
import { applyStatusUpdate, copyGitHubFields } from "./bugFieldWrites.js";
import { bugFromRow, resolveOperatorId } from "./bugRows.js";

const STATUS_CHANGED =
  "The status of this bug changed in the meantime; reload it and try again.";

// The row of the bug, locked until the transaction ends: a second change of
// the same bug waits here, then reads the status the first one wrote
const lockedBug = (id: string, transaction: Transaction) =>
  BugModel.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });

/** Writes bugs: creation, synchronization, status changes and their log. */
export class BugRepositoryImpl implements IBugRepository {
  public async saveOrUpdateBug(
    request: RequestModel<Bug>,
    statusReadAs?: string,
  ): Promise<ResponseModel<{ created: boolean; updated: boolean }>> {
    const response = new ResponseModel<{ created: boolean; updated: boolean }>(
      request.transactionId,
    );
    try {
      const bug = request.data;
      if (!bug) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Bug data is required.",
        );
      }
      // Locked as a status change locks it: an administrator's change waits
      // for the write, or the write waits for it
      await VARIAMOS_ORM.transaction(async (transaction) => {
        const dbBug = await BugModel.findOne({
          where: {
            githubRepo: bug.githubRepo,
            gitIssueNumber: bug.gitIssueNumber,
          },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });

        if (!dbBug) {
          await BugModel.create(
            {
              id: bug.id,
              title: bug.title,
              description: bug.description,
              // An issue opened on GitHub: its first text is the original
              originalTitle: bug.title,
              originalDescription: bug.description,
              priority: bug.priority,
              status: bug.status,
              githubRepo: bug.githubRepo,
              gitIssueNumber: bug.gitIssueNumber,
              githubCreator: bug.githubCreator,
              githubHtmlUrl: bug.githubHtmlUrl,
              githubAssignee: bug.githubAssignee,
              githubCreatedAt: bug.createdAt,
              createdAt: bug.createdAt,
              updatedAt: bug.updatedAt,
              createdById: bug.createdById || undefined,
              reporterEmail: bug.reporterEmail || undefined,
            },
            { transaction },
          );
          response.data = { created: true, updated: false };
        } else {
          const changed = copyGitHubFields(dbBug, bug, statusReadAs);
          if (changed) {
            await dbBug.save({ transaction });
            response.data = { created: false, updated: true };
          } else {
            response.data = { created: false, updated: false };
          }
        }
      });
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public rejectBug(
    request: RequestModel<{ id: string; adminId: string; logComment: string }>,
  ): Promise<ResponseModel<Bug>> {
    return this.moveBugTo(request, "pending", "rejected", "reject");
  }

  public restoreBug(
    request: RequestModel<{ id: string; adminId: string; logComment: string }>,
  ): Promise<ResponseModel<Bug>> {
    return this.moveBugTo(request, "rejected", "pending", "restore");
  }

  /**
   * Moves a bug still in `from` to `status` and logs the action, in one
   * transaction; a bug moved meanwhile is left as it is (MET-04).
   */
  private async moveBugTo(
    request: RequestModel<{ id: string; adminId: string; logComment: string }>,
    from: string,
    status: string,
    action: string,
  ): Promise<ResponseModel<Bug>> {
    const response = new ResponseModel<Bug>(request.transactionId);
    try {
      const data = request.data;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Request data is required.",
        );
      }
      const { id, adminId, logComment } = data;
      await VARIAMOS_ORM.transaction(async (t) => {
        const dbBug = await lockedBug(id, t);

        if (!dbBug) {
          response.withError(
            DomainErrorCodes.ENTITY_NOT_FOUND,
            "Local bug not found",
          );
          return;
        }
        if (dbBug.status !== from) {
          response.withError(DomainErrorCodes.CONFLICT, STATUS_CHANGED);
          return;
        }

        dbBug.status = status;
        await dbBug.save({ transaction: t });

        const resolvedOperatorId = await resolveOperatorId(adminId, t);

        await BugLogModel.create(
          {
            action,
            comment: logComment,
            bugId: dbBug.id ?? "",
            // No known operator is NULL: an empty id breaks the foreign key
            operatorId: resolvedOperatorId,
          },
          { transaction: t },
        );

        response.data = Bug.builder()
          .setId(dbBug.id)
          .setStatus(dbBug.status)
          .build();
      });
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async createLog(
    request: RequestModel<{
      action: string;
      comment: string;
      bugId: string;
      operatorId?: string;
    }>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    try {
      const data = request.data;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Log data is required.",
        );
      }
      const { action, comment, bugId, operatorId } = data;
      await BugLogModel.create({
        action,
        comment,
        bugId,
        operatorId: operatorId || undefined,
      });
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async createBug(
    request: RequestModel<{
      title: string;
      description: string;
      priority: BugPriorityValue;
      category: string;
      component?: BugComponentValue;
      githubRepo?: string;
      createdById: string;
      resolvedFile?: { filePath: string; fileType: string };
      reporterEmail: string;
      status: string;
      logComment: string;
      gitIssueNumber?: number;
      githubHtmlUrl?: string;
    }>,
  ): Promise<ResponseModel<Bug>> {
    const response = new ResponseModel<Bug>(request.transactionId);
    try {
      const data = request.data;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Request data is required.",
        );
      }
      const {
        title,
        description,
        priority,
        category,
        component,
        githubRepo,
        createdById,
        resolvedFile,
        reporterEmail,
        status,
        logComment,
        gitIssueNumber,
        githubHtmlUrl,
      } = data;

      await VARIAMOS_ORM.transaction(async (t) => {
        const dbBug = await BugModel.create(
          {
            title,
            description,
            // Kept as reported: approval may reword title and description
            originalTitle: title,
            originalDescription: description,
            priority,
            category,
            component,
            status,
            githubRepo,
            reporterEmail,
            createdById: createdById || undefined,
            gitIssueNumber,
            githubHtmlUrl,
          },
          { transaction: t },
        );

        if (resolvedFile) {
          await BugAttachmentModel.create(
            {
              filePath: resolvedFile.filePath,
              fileType: resolvedFile.fileType,
              bugId: dbBug.id ?? "",
            },
            { transaction: t },
          );
        }

        await BugLogModel.create(
          {
            action: "create",
            comment: logComment,
            bugId: dbBug.id ?? "",
            operatorId: createdById || undefined,
          },
          { transaction: t },
        );

        const freshBug = await BugModel.findByPk(dbBug.id, {
          include: [
            { model: BugAttachmentModel, as: "attachments" },
            {
              model: UserModel,
              as: "createdBy",
              attributes: ["name", "email"],
            },
          ],
          transaction: t,
        });
        // Created just above, in the same transaction
        if (!freshBug)
          throw new Error("The created bug could not be read back.");

        response.data = bugFromRow(freshBug).build();
      });
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async findRecentDuplicate(
    request: RequestModel<BugDuplicateQuery>,
  ): Promise<ResponseModel<Bug>> {
    const response = new ResponseModel<Bug>(request.transactionId);
    const query = request.data;
    if (!query) return response;
    try {
      const row = await BugModel.findOne({
        where: {
          title: query.title,
          description: query.description,
          category: query.category,
          reporterEmail: query.reporterEmail,
          // A guest's report has no account
          createdById: query.createdById ?? { [Op.is]: literal("NULL") },
          createdAt: { [Op.gte]: query.since },
        },
        include: [
          { model: BugAttachmentModel, as: "attachments" },
          {
            model: UserModel,
            as: "createdBy",
            attributes: ["name", "email"],
          },
        ],
        order: [["createdAt", "DESC"]],
      });
      if (row) response.data = bugFromRow(row).build();
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async changeStatus(
    request: RequestModel<{ id: string; from: string }>,
    work: StatusChangeWork,
  ): Promise<ResponseModel<Bug>> {
    const response = new ResponseModel<Bug>(request.transactionId);
    const data = request.data;
    if (!data) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }
    try {
      await VARIAMOS_ORM.transaction(async (t) => {
        const dbBug = await lockedBug(data.id, t);
        if (!dbBug) {
          response.withError(
            DomainErrorCodes.ENTITY_NOT_FOUND,
            "Bug not found",
          );
          return;
        }
        if (dbBug.status !== data.from) {
          response.withError(DomainErrorCodes.CONFLICT, STATUS_CHANGED);
          return;
        }

        const change = await work();
        if (typeof change === "string") {
          response.withError(DomainErrorCodes.INVALID_INPUT, change);
          return;
        }
        const { update, logAction, note } = change;

        applyStatusUpdate(dbBug, update);
        await dbBug.save({ transaction: t });

        const resolvedOperatorId = await resolveOperatorId(update.adminId, t);
        await BugLogModel.create(
          {
            action: logAction ?? update.status,
            comment: update.comment,
            bugId: dbBug.id ?? "",
            // No known operator is NULL: an empty id breaks the foreign key
            operatorId: resolvedOperatorId,
          },
          { transaction: t },
        );
        if (note) {
          await BugNoteModel.create(
            { bugId: dbBug.id ?? "", body: note, kind: "audit" },
            { transaction: t },
          );
        }

        response.data = Bug.builder()
          .setId(dbBug.id)
          .setStatus(dbBug.status)
          .build();
      });
    } catch (error) {
      logger.err(error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }
}
