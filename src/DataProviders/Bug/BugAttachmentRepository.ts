import { ForeignKeyConstraintError, QueryTypes } from "sequelize";
import { BugAttachment } from "#src/Domain/Bug/Entity/BugAttachment.js";
import type { IBugAttachmentRepository } from "#src/Domain/Bug/Repository/IBugAttachmentRepository.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { INTERNAL_ERROR_MESSAGE } from "#src/Domain/Core/Error/InternalErrorMessage.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import { logRepositoryError } from "../logRepositoryError.js";
import { transactionOf } from "../transactionOf.js";
import { BugAttachmentModel } from "./BugAttachment.js";

/** The files attached to bugs. */
export class BugAttachmentRepositoryImpl implements IBugAttachmentRepository {
  public async updateAttachmentPath(
    request: RequestModel<{ id: number; filePath: string }>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    try {
      const data = request.data;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Request data is required.",
        );
      }
      const { id, filePath } = data;
      const transaction = transactionOf(undefined, VARIAMOS_ORM);
      await BugAttachmentModel.update(
        { filePath },
        { where: { id }, ...(transaction ? { transaction } : {}) },
      );
    } catch (error) {
      logRepositoryError("BugAttachmentRepository.updateAttachmentPath", error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async createAttachment(
    request: RequestModel<{
      filePath: string;
      fileType: string;
      bugId: string;
      maxPerBug: number;
    }>,
  ): Promise<ResponseModel<BugAttachment>> {
    const response = new ResponseModel<BugAttachment>(request.transactionId);
    try {
      const data = request.data;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Attachment data is required.",
        );
      }
      const { filePath, fileType, bugId, maxPerBug } = data;
      const attachment = await VARIAMOS_ORM.transaction(async (transaction) => {
        // One file at a time for a bug: without the lock, two files sent at
        // once each counted the same files, and both passed the limit
        const bugs = await VARIAMOS_ORM.query(
          `SELECT id FROM ${DB_SCHEMA}.bugs WHERE id = :bugId
             FOR NO KEY UPDATE`,
          { replacements: { bugId }, type: QueryTypes.SELECT, transaction },
        );
        if (bugs.length === 0) return "missing";
        const kept = await BugAttachmentModel.count({
          where: { bugId },
          transaction,
        });
        if (kept >= maxPerBug) return "full";
        return await BugAttachmentModel.create(
          { filePath, fileType, bugId },
          { transaction },
        );
      });
      if (attachment === "missing") {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Bug not found.",
        );
      }
      if (attachment === "full") {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          `A bug keeps at most ${maxPerBug} files.`,
        );
      }
      response.data = BugAttachment.builder()
        .setId(attachment.id)
        .setFilePath(attachment.filePath)
        .setFileType(attachment.fileType)
        .setBugId(attachment.bugId)
        .build();
    } catch (error) {
      // A bug deleted since it was read: the caller removes the stored file
      if (error instanceof ForeignKeyConstraintError) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Bug not found.",
        );
      }
      logRepositoryError("BugAttachmentRepository.createAttachment", error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async deleteAttachment(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);
    try {
      const id = request.data;
      if (!id) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Attachment ID is required.",
        );
      }
      await BugAttachmentModel.destroy({ where: { id } });
    } catch (error) {
      logRepositoryError("BugAttachmentRepository.deleteAttachment", error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }

  public async findAttachmentById(
    request: RequestModel<string>,
  ): Promise<ResponseModel<BugAttachment | null>> {
    const response = new ResponseModel<BugAttachment | null>(
      request.transactionId,
    );
    try {
      const id = request.data;
      if (!id) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Attachment ID is required.",
        );
      }
      const attachment = await BugAttachmentModel.findByPk(id);
      response.data = attachment
        ? BugAttachment.builder()
            .setId(attachment.id)
            .setFilePath(attachment.filePath)
            .setFileType(attachment.fileType)
            .setBugId(attachment.bugId)
            .build()
        : null;
    } catch (error) {
      logRepositoryError("BugAttachmentRepository.findAttachmentById", error);
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return response;
  }
}
