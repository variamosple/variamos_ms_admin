import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugAttachment } from "#src/Domain/Bug/Entity/BugAttachment.js";
import type { BugNote } from "#src/Domain/Bug/Entity/BugNote.js";
import type { BugRepositories } from "#src/Domain/Bug/Repository/BugRepositories.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import {
  ALLOWED_FILE_TYPES_LABEL,
  detectAllowedFileType,
} from "#src/Domain/Core/File/AllowedFileType.js";
import type { UploadedFile } from "#src/Domain/Core/File/UploadedFile.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";

/** Files one bug keeps at most (EV-145, MET-21). */
export const MAX_ATTACHMENTS_PER_BUG = 10;

// Written by the service only; the screen reads the kind (FEA-03)
const AUDIT_PREFIX = "[Audit]";

interface Refusal {
  code: DomainErrorCodes;
  message: string;
}

/**
 * Why a file cannot be added to the bug: none once it is rejected or purged,
 * as the purge would never reach it, and a bounded number (EV-145, MET-21).
 */
const fileRefusalOf = (bug: Bug): Refusal | null => {
  if (bug.status === "rejected" || bug.status === "purged") {
    return {
      code: DomainErrorCodes.CONFLICT,
      message: `A ${bug.status} bug takes no new file.`,
    };
  }
  if ((bug.attachments?.length ?? 0) >= MAX_ATTACHMENTS_PER_BUG) {
    return {
      code: DomainErrorCodes.INVALID_INPUT,
      message: `A bug keeps at most ${MAX_ATTACHMENTS_PER_BUG} files.`,
    };
  }
  return null;
};

/**
 * Why a note cannot be written: the discussion is local until the decision,
 * then goes on GitHub, and an audit trace is the service's (EV-145, MET-21,
 * FEA-03).
 */
const noteRefusalOf = (bug: Bug, body: string): Refusal | null => {
  if (bug.status !== "pending") {
    return {
      code: DomainErrorCodes.CONFLICT,
      message:
        "This discussion is closed once the bug is decided. Please use GitHub to communicate.",
    };
  }
  if (body.startsWith(AUDIT_PREFIX)) {
    return {
      code: DomainErrorCodes.INVALID_INPUT,
      message: `A note cannot start with ${AUDIT_PREFIX}: audit notes are written by the service.`,
    };
  }
  return null;
};

export class BugAttachmentUseCase {
  public constructor(
    private readonly repositories: Pick<
      BugRepositories,
      "attachments" | "notes" | "queries"
    >,
    private readonly storageService: IStorageService,
    private readonly logger: ILogger,
    private readonly journal: IActivityJournal,
  ) {}

  /** Recorded in the activity journal: the bug and its type, not the file. */
  public async addAttachment(
    request: RequestModel<{
      bugId: string;
      file: UploadedFile | null;
    }>,
  ): Promise<ResponseModel<BugAttachment>> {
    return await withJournal(
      this.journal,
      {
        actorId: request.actorId,
        action: "bug.attachment.create",
        entityType: "bug",
        entityId: request.data?.bugId,
        transactionId: request.transactionId,
      },
      () => this.storeAttachment(request),
      (created) => ({
        after: {
          attachmentId: created.data?.id ?? null,
          fileType: created.data?.fileType ?? null,
        },
      }),
    );
  }

  private async storeAttachment(
    request: RequestModel<{
      bugId: string;
      file: UploadedFile | null;
    }>,
  ): Promise<ResponseModel<BugAttachment>> {
    const data = request.data;
    const response = new ResponseModel<BugAttachment>(request.transactionId);
    if (!data) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Request data is required.",
      );
    }
    if (!data.file) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "File is required.",
      );
    }
    const fileType = detectAllowedFileType(
      data.file.content,
      data.file.originalName,
    );
    if (!fileType) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        `Unsupported file type. Allowed: ${ALLOWED_FILE_TYPES_LABEL}.`,
      );
    }
    const refusal = await this.refusalFor(
      request.transactionId,
      data.bugId,
      fileRefusalOf,
    );
    if (refusal)
      return response.withErrorPromise(refusal.code, refusal.message);

    const filePath = await this.storageService.saveFile(
      data.file.content,
      fileType.extension,
    );
    try {
      const created = await this.repositories.attachments.createAttachment(
        new RequestModel(request.transactionId, {
          filePath,
          fileType: fileType.mimeType,
          bugId: data.bugId,
          maxPerBug: MAX_ATTACHMENTS_PER_BUG,
        }),
      );
      if (created.errorCode) {
        await this.removeUnrecorded(filePath);
      }
      return created;
    } catch (error) {
      await this.removeUnrecorded(filePath);
      throw error;
    }
  }

  // A file no row records: its removal failing is only logged, the answer
  // stays the one of the write
  private async removeUnrecorded(filePath: string): Promise<void> {
    try {
      await this.storageService.deleteFile(filePath);
    } catch (error) {
      this.logger.err(
        `Stored file ${filePath} kept without its attachment: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Recorded in the activity journal, the only trace of a deletion: the
   * attachment, and its bug and type once found.
   */
  public async deleteAttachment(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    let deleted: BugAttachment | undefined;
    return await withJournal(
      this.journal,
      {
        actorId: request.actorId,
        action: "bug.attachment.delete",
        entityType: "bug",
        before: { attachmentId: request.data ?? null },
        transactionId: request.transactionId,
      },
      () =>
        this.removeAttachment(request, (attachment) => {
          deleted = attachment;
        }),
      () => ({
        entityId: deleted?.bugId,
        before: {
          attachmentId: request.data ?? null,
          fileType: deleted?.fileType ?? null,
        },
      }),
    );
  }

  private async removeAttachment(
    request: RequestModel<string>,
    onFound: (attachment: BugAttachment) => void,
  ): Promise<ResponseModel<void>> {
    const id = request.data;
    const response = new ResponseModel<void>(request.transactionId);
    if (!id) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Attachment ID is required.",
      );
    }
    const attachmentResp =
      await this.repositories.attachments.findAttachmentById(
        new RequestModel(request.transactionId, id),
      );
    if (!attachmentResp.data) {
      return response.withErrorPromise(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "Attachment not found.",
      );
    }
    onFound(attachmentResp.data);
    const filePath = attachmentResp.data.filePath;
    // The row goes only with its file: a row deleted over a file left on
    // the disk would leave nothing to find it by (EV-145, MET-10)
    if (filePath && filePath !== "/purged") {
      try {
        await this.storageService.deleteFile(filePath);
      } catch (error) {
        this.logger.err(
          `Attachment ${id} kept, its file not deleted: ${errorMessage(error)}`,
        );
        return response.withErrorPromise(
          DomainErrorCodes.SYSTEM_ERROR,
          "The file could not be deleted; the attachment was kept.",
        );
      }
    }
    return this.repositories.attachments.deleteAttachment(request);
  }

  /**
   * A comment written by an administrator, checked against its bug.
   * Recorded in the activity journal: the bug and the note, not its text.
   */
  public async createNote(
    request: RequestModel<{ bugId: string; body: string; authorId?: string }>,
  ): Promise<ResponseModel<BugNote>> {
    return await withJournal(
      this.journal,
      {
        actorId: request.actorId ?? request.data?.authorId,
        action: "bug.note.create",
        entityType: "bug",
        entityId: request.data?.bugId,
        transactionId: request.transactionId,
      },
      () => this.writeNote(request),
      (created) => ({ after: { noteId: created.data?.id ?? null } }),
    );
  }

  private async writeNote(
    request: RequestModel<{ bugId: string; body: string; authorId?: string }>,
  ): Promise<ResponseModel<BugNote>> {
    const response = new ResponseModel<BugNote>(request.transactionId);
    const data = request.data;
    const body = data?.body?.trim();
    if (!data || !body) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "The note is empty.",
      );
    }
    const refusal = await this.refusalFor(
      request.transactionId,
      data.bugId,
      (bug) => noteRefusalOf(bug, body),
    );
    if (refusal)
      return response.withErrorPromise(refusal.code, refusal.message);
    return this.repositories.notes.createNote(
      new RequestModel(
        request.transactionId,
        { bugId: data.bugId, body, authorId: data.authorId, kind: "comment" },
        request.actorId,
      ),
    );
  }

  // The bug read first: a missing one is 404, not a foreign key error
  private async refusalFor(
    transactionId: string | undefined,
    bugId: string,
    refusalOf: (bug: Bug) => Refusal | null,
  ): Promise<Refusal | null> {
    const found = await this.repositories.queries.findById(
      new RequestModel(transactionId, bugId),
    );
    if (found.errorCode) {
      return {
        code: found.errorCode,
        message: found.message ?? "The bug could not be read.",
      };
    }
    if (!found.data) {
      return {
        code: DomainErrorCodes.ENTITY_NOT_FOUND,
        message: "Bug not found.",
      };
    }
    return refusalOf(found.data);
  }
}
