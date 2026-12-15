import { type MockProxy, mock } from "vitest-mock-extended";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugAttachment } from "#src/Domain/Bug/Entity/BugAttachment.js";
import { BugNote } from "#src/Domain/Bug/Entity/BugNote.js";
import type { IBugAttachmentRepository } from "#src/Domain/Bug/Repository/IBugAttachmentRepository.js";
import type { IBugNoteRepository } from "#src/Domain/Bug/Repository/IBugNoteRepository.js";
import type { IBugQueryRepository } from "#src/Domain/Bug/Repository/IBugQueryRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { UploadedFile } from "#src/Domain/Core/File/UploadedFile.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import {
  BugAttachmentUseCase,
  MAX_ATTACHMENTS_PER_BUG,
} from "./BugAttachmentUseCase.js";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const HTML_BYTES = new TextEncoder().encode("<html><script>alert(1)</script>");

describe("BugAttachmentUseCase", () => {
  let useCase: BugAttachmentUseCase;
  let logger: MockProxy<ILogger>;
  let mockBugRepository: MockProxy<
    IBugAttachmentRepository & IBugNoteRepository
  >;
  let mockQueries: MockProxy<IBugQueryRepository>;
  // The bug the files and notes go to
  const bugIn = (status: string, attachments = 0) =>
    new ResponseModel<Bug | null>("tx").withResponse(
      Bug.builder()
        .setId("bug-123")
        .setTitle("Crash")
        .setDescription("It crashes")
        .setStatus(status)
        .setAttachments(
          Array.from({ length: attachments }, (_, i) => ({
            id: i + 1,
            bugId: "bug-123",
            filePath: `/uploads/${i}.png`,
            fileType: "image/png",
          })),
        )
        .build(),
    );
  let mockStorageService: MockProxy<IStorageService>;
  let mockJournal: MockProxy<IActivityJournal>;

  beforeEach(() => {
    logger = mock<ILogger>();
    mockBugRepository = mock<IBugAttachmentRepository & IBugNoteRepository>();
    mockQueries = mock<IBugQueryRepository>();
    mockQueries.findById.mockResolvedValue(bugIn("pending"));
    mockStorageService = mock<IStorageService>();
    mockJournal = mock<IActivityJournal>();
    useCase = new BugAttachmentUseCase(
      {
        attachments: mockBugRepository,
        notes: mockBugRepository,
        queries: mockQueries,
      },
      mockStorageService,
      logger,
      mockJournal,
    );
  });

  describe("addAttachment", () => {
    it("should add attachment successfully", async () => {
      const mockAttachment = {
        id: 1,
        filePath: "/uploads/file.png",
        fileType: "image/png",
        bugId: "bug-123",
      };
      mockBugRepository.createAttachment.mockResolvedValue(
        new ResponseModel<BugAttachment>("tx-1").withResponse(mockAttachment),
      );
      mockStorageService.saveFile.mockResolvedValue("/uploads/file.png");

      const req = new RequestModel("tx-1", {
        bugId: "bug-123",
        file: { content: PNG_BYTES, originalName: "screenshot.jpeg" },
      });

      const res = await useCase.addAttachment(req);

      expect(res.data).toBe(mockAttachment);
      // The extension and type come from the detected content, not the name
      expect(mockStorageService.saveFile).toHaveBeenCalledWith(
        PNG_BYTES,
        "png",
      );
      expect(mockBugRepository.createAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            filePath: "/uploads/file.png",
            fileType: "image/png",
            bugId: "bug-123",
            maxPerBug: MAX_ATTACHMENTS_PER_BUG,
          },
        }),
      );
      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      // The bug and the type, never the file
      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "bug.attachment.create",
          entityType: "bug",
          entityId: "bug-123",
          outcome: "success",
          after: { attachmentId: 1, fileType: "image/png" },
        }),
      );
    });

    it("should refuse an unsupported file type without storing it", async () => {
      const req = new RequestModel("tx-1", {
        bugId: "bug-123",
        file: { content: HTML_BYTES, originalName: "image.png" },
      });

      const res = await useCase.addAttachment(req);

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe(
        "Unsupported file type. Allowed: PNG, JPEG, GIF, WebP, PDF, TXT, LOG.",
      );
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
      expect(mockBugRepository.createAttachment).not.toHaveBeenCalled();
    });

    it("should delete the stored file when the attachment cannot be recorded", async () => {
      mockStorageService.saveFile.mockResolvedValue("/uploads/orphan.png");
      mockBugRepository.createAttachment.mockResolvedValue(
        new ResponseModel<BugAttachment>("tx-1").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Database down",
        ),
      );

      const res = await useCase.addAttachment(
        new RequestModel("tx-1", {
          bugId: "bug-123",
          file: { content: PNG_BYTES, originalName: "file.png" },
        }),
      );

      expect(res.errorCode).toBe("SYSTEM_ERROR");
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/orphan.png",
      );
    });

    it("should delete the stored file and rethrow when recording throws", async () => {
      mockStorageService.saveFile.mockResolvedValue("/uploads/orphan.png");
      mockBugRepository.createAttachment.mockRejectedValue(
        new Error("Connection lost"),
      );

      await expect(
        useCase.addAttachment(
          new RequestModel("tx-1", {
            bugId: "bug-123",
            file: { content: PNG_BYTES, originalName: "file.png" },
          }),
        ),
      ).rejects.toThrow("Connection lost");
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/orphan.png",
      );
    });

    it("should return error if request data is missing", async () => {
      const req = new RequestModel<{
        bugId: string;
        file: UploadedFile | null;
      }>("tx-1", undefined);
      const res = await useCase.addAttachment(req);
      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe("Request data is required.");
    });

    it("should return error if file is missing in data", async () => {
      const req = new RequestModel("tx-1", {
        bugId: "bug-123",
        file: null,
      });
      const res = await useCase.addAttachment(req);
      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe("File is required.");
    });
  });

  describe("deleteAttachment", () => {
    it("should delete attachment successfully and delete physical file", async () => {
      const mockAttachment: BugAttachment = {
        id: 1,
        filePath: "/uploads/file.png",
        fileType: "image/png",
        bugId: "bug-123",
      };
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(
          mockAttachment,
        ),
      );
      mockBugRepository.deleteAttachment.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel("tx-1", "att-123");
      const res = await useCase.deleteAttachment(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/file.png",
      );
      expect(mockBugRepository.deleteAttachment).toHaveBeenCalledWith(req);
    });

    it("records the deletion with its bug, as it leaves no other trace", async () => {
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse({
          id: 1,
          filePath: "/uploads/file.png",
          fileType: "image/png",
          bugId: "bug-123",
        }),
      );
      mockBugRepository.deleteAttachment.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      await useCase.deleteAttachment(
        new RequestModel("tx-1", "att-123", "admin-1"),
      );

      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "admin-1",
          action: "bug.attachment.delete",
          entityType: "bug",
          entityId: "bug-123",
          outcome: "success",
          before: { attachmentId: "att-123", fileType: "image/png" },
        }),
      );
    });

    it("records a refused deletion with the attachment asked for", async () => {
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(null),
      );

      await useCase.deleteAttachment(
        new RequestModel("tx-1", "missing-id", "admin-1"),
      );

      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "bug.attachment.delete",
          entityId: null,
          outcome: "failed",
          errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
          before: { attachmentId: "missing-id" },
        }),
      );
    });

    it("should return error if ID is missing", async () => {
      const req = new RequestModel<string>("tx-1", undefined);
      const res = await useCase.deleteAttachment(req);
      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe("Attachment ID is required.");
    });

    it("should return error if attachment is not found", async () => {
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(null),
      );

      const req = new RequestModel("tx-1", "missing-id");
      const res = await useCase.deleteAttachment(req);
      expect(res.errorCode).toBe("ENTITY_NOT_FOUND");
      expect(res.message).toBe("Attachment not found.");
    });

    it("keeps the attachment when its file cannot be deleted (EV-145, MET-10)", async () => {
      const mockAttachment: BugAttachment = {
        id: 1,
        filePath: "/uploads/file.png",
        fileType: "image/png",
        bugId: "bug-123",
      };
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(
          mockAttachment,
        ),
      );
      mockStorageService.deleteFile.mockRejectedValue(new Error("Disk error"));
      mockBugRepository.deleteAttachment.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel("tx-1", "att-123");
      const res = await useCase.deleteAttachment(req);

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(res.message).toBe(
        "The file could not be deleted; the attachment was kept.",
      );
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/file.png",
      );
      expect(mockBugRepository.deleteAttachment).not.toHaveBeenCalled();
      expect(logger.err).toHaveBeenCalledWith(
        "Attachment att-123 kept, its file not deleted: Disk error",
      );
    });

    it("should not try to delete physical file if filePath is empty", async () => {
      const mockAttachment: BugAttachment = {
        id: 1,
        filePath: "",
        fileType: "image/png",
        bugId: "bug-123",
      };
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(
          mockAttachment,
        ),
      );
      mockBugRepository.deleteAttachment.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel("tx-1", "att-123");
      const res = await useCase.deleteAttachment(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      expect(mockBugRepository.deleteAttachment).toHaveBeenCalledWith(req);
    });

    it("should not try to delete physical file if filePath is /purged", async () => {
      const mockAttachment: BugAttachment = {
        id: 1,
        filePath: "/purged",
        fileType: "image/png",
        bugId: "bug-123",
      };
      mockBugRepository.findAttachmentById.mockResolvedValue(
        new ResponseModel<BugAttachment | null>("tx-1").withResponse(
          mockAttachment,
        ),
      );
      mockBugRepository.deleteAttachment.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel("tx-1", "att-123");
      const res = await useCase.deleteAttachment(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      expect(mockBugRepository.deleteAttachment).toHaveBeenCalledWith(req);
    });
  });

  describe("createNote", () => {
    it("should create note successfully", async () => {
      const mockNote = BugNote.builder()
        .setId(1)
        .setBugId("bug-123")
        .setBody("Test note body")
        .setCreatedAt(new Date())
        .build();
      mockBugRepository.createNote.mockResolvedValue(
        new ResponseModel<BugNote>("tx-1").withResponse(mockNote),
      );

      const req = new RequestModel("tx-1", {
        bugId: "bug-123",
        body: "  Test note body ",
        authorId: "admin-1",
      });
      const res = await useCase.createNote(req);

      expect(res.data).toBe(mockNote);
      // A comment, whatever its text (FEA-03)
      expect(mockBugRepository.createNote.mock.calls[0]?.[0].data).toEqual({
        bugId: "bug-123",
        body: "Test note body",
        authorId: "admin-1",
        kind: "comment",
      });
      // The note, never its text
      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "bug.note.create",
          entityType: "bug",
          entityId: "bug-123",
          outcome: "success",
          before: null,
          after: { noteId: 1 },
        }),
      );
    });
  });

  describe("checks against the bug (EV-145, MET-21, FEA-03)", () => {
    const file = { content: PNG_BYTES, originalName: "shot.png" };
    const note = (body: string) =>
      useCase.createNote(new RequestModel("tx", { bugId: "bug-123", body }));
    const attach = () =>
      useCase.addAttachment(new RequestModel("tx", { bugId: "bug-123", file }));

    it.each(["", "   "])("refuses an empty note: %j", async (body) => {
      const res = await note(body);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockBugRepository.createNote).not.toHaveBeenCalled();
    });

    it("answers 404 for a note on a bug that does not exist", async () => {
      mockQueries.findById.mockResolvedValue(
        new ResponseModel<Bug | null>("tx").withResponse(null),
      );

      const res = await note("Hello");

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(mockBugRepository.createNote).not.toHaveBeenCalled();
    });

    it.each(["open", "rejected", "closed"])(
      "refuses a note once the bug is decided: %s",
      async (status) => {
        mockQueries.findById.mockResolvedValue(bugIn(status));

        const res = await note("Hello");

        expect(res.errorCode).toBe(DomainErrorCodes.CONFLICT);
        expect(res.message).toMatch(/use GitHub/);
        expect(mockBugRepository.createNote).not.toHaveBeenCalled();
      },
    );

    it("refuses a note that would pass for an audit trace", async () => {
      const res = await note(
        "[Audit] The administrator modified the following fields:\n* Priority: low -> critical",
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockBugRepository.createNote).not.toHaveBeenCalled();
    });

    it("answers 404 for a file on a bug that does not exist", async () => {
      mockQueries.findById.mockResolvedValue(
        new ResponseModel<Bug | null>("tx").withResponse(null),
      );

      const res = await attach();

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
    });

    it.each(["rejected", "purged"])(
      "stores no file on a %s bug, which the purge would not reach",
      async (status) => {
        mockQueries.findById.mockResolvedValue(bugIn(status));

        const res = await attach();

        expect(res.errorCode).toBe(DomainErrorCodes.CONFLICT);
        expect(mockStorageService.saveFile).not.toHaveBeenCalled();
      },
    );

    it("stores no eleventh file", async () => {
      mockQueries.findById.mockResolvedValue(
        bugIn("pending", MAX_ATTACHMENTS_PER_BUG),
      );

      const res = await attach();

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("A bug keeps at most 10 files.");
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
    });

    it("keeps the answer of a failed write when the file cannot be removed", async () => {
      mockStorageService.saveFile.mockResolvedValue("/uploads/x.png");
      mockBugRepository.createAttachment.mockResolvedValue(
        new ResponseModel<BugAttachment>("tx").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "db down",
        ),
      );
      mockStorageService.deleteFile.mockRejectedValue(new Error("EROFS"));

      const res = await attach();

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(logger.err).toHaveBeenCalledWith(
        "Stored file /uploads/x.png kept without its attachment: EROFS",
      );
    });
  });
});
