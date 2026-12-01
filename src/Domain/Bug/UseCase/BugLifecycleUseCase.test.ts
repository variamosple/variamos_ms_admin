import { assert } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { IBugAttachmentRepository } from "#src/Domain/Bug/Repository/IBugAttachmentRepository.js";
import type { IBugNoteRepository } from "#src/Domain/Bug/Repository/IBugNoteRepository.js";
import type { IBugQueryRepository } from "#src/Domain/Bug/Repository/IBugQueryRepository.js";
import type { IBugRepository } from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import { BugLifecycleUseCase } from "./BugLifecycleUseCase.js";

describe("BugLifecycleUseCase", () => {
  let useCase: BugLifecycleUseCase;
  let logger: MockProxy<ILogger>;
  let mockBugRepository: MockProxy<
    IBugRepository &
      IBugQueryRepository &
      IBugAttachmentRepository &
      IBugNoteRepository
  >;
  let mockIssueTracker: MockProxy<IIssueTrackerService>;
  let mockStorageService: MockProxy<IStorageService>;
  let mockGithubConfig: MockProxy<IBugTrackerConfig>;
  let mockTokenResolver: MockProxy<IGitHubTokenProvider>;
  let mockJournal: MockProxy<IActivityJournal>;
  let retentionDays = 7;

  beforeEach(() => {
    logger = mock<ILogger>();
    mockBugRepository = mock<
      IBugRepository &
        IBugQueryRepository &
        IBugAttachmentRepository &
        IBugNoteRepository
    >();
    mockIssueTracker = mock<IIssueTrackerService>();
    mockStorageService = mock<IStorageService>();
    mockGithubConfig = mock<IBugTrackerConfig>();
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue([
      "VariaMos/VariaMosAdmin",
    ]);
    mockTokenResolver = mock<IGitHubTokenProvider>();
    mockJournal = mock<IActivityJournal>();
    useCase = new BugLifecycleUseCase({
      repositories: {
        bugs: mockBugRepository,
        queries: mockBugRepository,
        attachments: mockBugRepository,
        notes: mockBugRepository,
      },
      issueTrackerService: mockIssueTracker,
      storageService: mockStorageService,
      githubConfig: mockGithubConfig,
      tokenResolver: mockTokenResolver,
      journal: mockJournal,
      logger,
      schedule: { getRejectedRetentionDays: async () => retentionDays },
    });
  });

  const createMockBug = (id: string, title = "New Bug", status = "pending") => {
    return Bug.builder()
      .setId(id)
      .setTitle(title)
      .setDescription("Detail description")
      .setStatus(status)
      .setGithubRepo("VariaMos/VariaMosAdmin")
      .build();
  };

  describe("updateStatus", () => {
    it("should fail update if bug not found", async () => {
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1"),
      );

      const req = new RequestModel("tx-1", {
        id: "nonexistent",
        status: "open",
        adminId: "admin-123",
      });

      const res = await useCase.updateStatus(req);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("should successfully update bug status and notify GitHub", async () => {
      const bug = createMockBug("bug-123", "Approval test", "pending");

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(100);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      const res = await useCase.updateStatus(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        expect.objectContaining({ title: "Approval test" }),
        "token",
      );
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "tx-1",
          data: expect.objectContaining({
            id: "bug-123",
            status: "open",
            adminId: "admin-123",
            gitIssueNumber: 100,
            githubHtmlUrl:
              "https://github.com/VariaMos/VariaMosAdmin/issues/100",
          }),
        }),
      );
    });
  });

  describe("rejectBug", () => {
    it("should reject bug successfully when bug is pending", async () => {
      const pendingBug = createMockBug("bug-1", "Pending Bug", "pending");
      const rejectedBug = createMockBug("bug-1", "Pending Bug", "rejected");

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(pendingBug),
      );
      mockBugRepository.rejectBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(rejectedBug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-1",
        adminId: "admin-123",
      });
      const res = await useCase.rejectBug(req);

      expect(res.data?.status).toBe("rejected");
      expect(mockBugRepository.rejectBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            id: "bug-1",
            adminId: "admin-123",
          }),
        }),
      );
    });

    it("should fail to reject if bug is not found", async () => {
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1"),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-missing",
        adminId: "admin-123",
      });
      const res = await useCase.rejectBug(req);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(mockBugRepository.rejectBug).not.toHaveBeenCalled();
    });

    it("should fail to reject if bug is not pending", async () => {
      const openBug = createMockBug("bug-2", "Open Bug", "open");

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(openBug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-2",
        adminId: "admin-123",
      });
      const res = await useCase.rejectBug(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Only pending bugs can be rejected.");
      expect(mockBugRepository.rejectBug).not.toHaveBeenCalled();
    });

    it("records the rejection and its refusal in the activity journal", async () => {
      mockBugRepository.findById.mockResolvedValueOnce(
        new ResponseModel<Bug>("tx-1").withResponse(
          createMockBug("bug-1", "Pending Bug", "pending"),
        ),
      );
      mockBugRepository.rejectBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(
          createMockBug("bug-1", "Pending Bug", "rejected"),
        ),
      );
      await useCase.rejectBug(
        new RequestModel("tx-1", { id: "bug-1", adminId: "admin-1" }),
      );
      mockBugRepository.findById.mockResolvedValueOnce(
        new ResponseModel<Bug>("tx-2").withResponse(
          createMockBug("bug-2", "Open Bug", "open"),
        ),
      );
      await useCase.rejectBug(
        new RequestModel(
          "tx-2",
          { id: "bug-2", adminId: "admin-1" },
          "admin-2",
        ),
      );

      expect(mockJournal.record).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          actorId: "admin-1",
          action: "bug.reject",
          entityType: "bug",
          entityId: "bug-1",
          outcome: "success",
        }),
      );
      expect(mockJournal.record).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          actorId: "admin-2",
          action: "bug.reject",
          entityId: "bug-2",
          outcome: "failed",
          errorCode: DomainErrorCodes.INVALID_INPUT,
        }),
      );
    });
  });

  describe("restoreBug", () => {
    it("should restore bug successfully when bug is rejected", async () => {
      const rejectedBug = createMockBug("bug-1", "Rejected Bug", "rejected");
      const pendingBug = createMockBug("bug-1", "Rejected Bug", "pending");

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(rejectedBug),
      );
      mockBugRepository.restoreBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(pendingBug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-1",
        adminId: "admin-123",
      });
      const res = await useCase.restoreBug(req);

      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "admin-123",
          action: "bug.restore",
          entityType: "bug",
          entityId: "bug-1",
          outcome: "success",
        }),
      );
      expect(res.data?.status).toBe("pending");
      expect(mockBugRepository.restoreBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            id: "bug-1",
            adminId: "admin-123",
          }),
        }),
      );
    });

    it("should fail to restore if bug is not found", async () => {
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1"),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-missing",
        adminId: "admin-123",
      });
      const res = await useCase.restoreBug(req);

      expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(mockBugRepository.restoreBug).not.toHaveBeenCalled();
    });

    it("should fail to restore if bug is not rejected", async () => {
      const openBug = createMockBug("bug-2", "Open Bug", "open");

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(openBug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-2",
        adminId: "admin-123",
      });
      const res = await useCase.restoreBug(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Only rejected bugs can be restored.");
      expect(mockBugRepository.restoreBug).not.toHaveBeenCalled();
    });
  });

  describe("purgeExpiredRejectedBugs", () => {
    beforeEach(() => {
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-id"),
      );
    });

    afterEach(() => {
      retentionDays = 7;
    });

    // ADM-N52: a pass that meets an error fails, so that its task alerts
    it("purges the other bugs when one fails, then fails the pass", async () => {
      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([
          createMockBug("bug-1", "First", "rejected"),
          createMockBug("bug-2", "Second", "rejected"),
        ]),
      );
      mockBugRepository.updateStatus
        .mockResolvedValueOnce(
          new ResponseModel<Bug>("tx-id").withError(
            DomainErrorCodes.SYSTEM_ERROR,
            "db down",
          ),
        )
        .mockResolvedValueOnce(new ResponseModel<Bug>("tx-id"));

      await expect(useCase.purgeExpiredRejectedBugs()).rejects.toThrow(
        "1 of 2 expired rejected bugs not purged",
      );

      expect(mockBugRepository.updateStatus).toHaveBeenCalledTimes(2);
      expect(mockBugRepository.createLog).toHaveBeenCalledOnce();
      expect(logger.err).toHaveBeenCalledWith("Bug bug-1 not purged: db down");
    });

    it("fails when the expired bugs cannot be read", async () => {
      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Internal server error",
        ),
      );

      await expect(useCase.purgeExpiredRejectedBugs()).rejects.toThrow(
        "Expired rejected bugs not read: Internal server error",
      );
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("purges the rejected bugs older than the configured retention", async () => {
      retentionDays = 30;
      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([]),
      );

      await useCase.purgeExpiredRejectedBugs();

      const threshold = mockBugRepository.findExpiredRejectedBugs.mock
        .calls[0]?.[0].data as Date;
      const expected = new Date();
      expected.setDate(expected.getDate() - 30);
      expect(Math.abs(threshold.getTime() - expected.getTime())).toBeLessThan(
        5000,
      );
    });

    it("should process purge for expired bugs and delete attachments", async () => {
      const expiredBug = createMockBug("999", "Old rejected bug", "rejected");
      expiredBug.attachments = [
        {
          id: 1,
          filePath: "/uploads/old.png",
          fileType: "image/png",
          bugId: "999",
        },
        { id: 2, filePath: "/purged", fileType: "image/png", bugId: "999" },
        { id: 3, filePath: "", fileType: "image/png", bugId: "999" },
      ];

      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([expiredBug]),
      );

      await useCase.purgeExpiredRejectedBugs();

      const calls = mockBugRepository.findExpiredRejectedBugs.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const dateArg = calls[0]?.[0].data;
      expect(dateArg).toBeDefined();
      if (dateArg === undefined || dateArg === null) {
        throw new Error("dateArg is undefined");
      }
      const expectedDate = new Date();
      expectedDate.setDate(expectedDate.getDate() - 7);
      expect(Math.abs(dateArg.getTime() - expectedDate.getTime())).toBeLessThan(
        5000,
      );

      expect(logger.info).toHaveBeenCalledWith(
        "Found 1 expired rejected bugs to purge.",
      );
      expect(logger.info).toHaveBeenCalledWith(
        "Expired rejected bugs purging complete.",
      );

      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/old.png",
      );
      expect(mockStorageService.deleteFile).not.toHaveBeenCalledWith("/purged");
      expect(mockStorageService.deleteFile).not.toHaveBeenCalledWith("");

      expect(mockBugRepository.updateAttachmentPath).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: { id: 1, filePath: "/purged" },
        }),
      );
      expect(mockBugRepository.updateAttachmentPath).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: 2 }),
        }),
      );
      expect(mockBugRepository.updateAttachmentPath).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: 3 }),
        }),
      );
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: {
            id: "999",
            status: "purged",
            adminId: "",
            // MET-27: the text first reported goes with the purge
            clearOriginalReport: true,
          },
        }),
      );
      expect(mockBugRepository.createLog).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: {
            action: "purge",
            comment:
              "Bug status changed to purged. Physical attachments deleted due to retention policy.",
            bugId: "999",
          },
        }),
      );
    });

    it("should process purge for expired bugs with no attachments", async () => {
      const expiredBug = createMockBug("999", "Old rejected bug", "rejected");
      expiredBug.attachments = [];

      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([expiredBug]),
      );

      await useCase.purgeExpiredRejectedBugs();

      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      expect(mockBugRepository.updateAttachmentPath).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: {
            id: "999",
            status: "purged",
            adminId: "",
            // MET-27: the text first reported goes with the purge
            clearOriginalReport: true,
          },
        }),
      );
      expect(mockBugRepository.createLog).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            action: "purge",
            comment: "Bug status changed to purged. No attachments to delete.",
            bugId: "999",
          },
        }),
      );
    });

    it("should process purge for expired bugs with undefined attachments", async () => {
      const expiredBug = createMockBug("999", "Old rejected bug", "rejected");
      expiredBug.attachments = undefined;

      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([expiredBug]),
      );

      await useCase.purgeExpiredRejectedBugs();

      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: {
            id: "999",
            status: "purged",
            adminId: "",
            // MET-27: the text first reported goes with the purge
            clearOriginalReport: true,
          },
        }),
      );
      expect(mockBugRepository.createLog).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            action: "purge",
            comment: "Bug status changed to purged. No attachments to delete.",
            bugId: "999",
          },
        }),
      );
    });

    it("should process purge for expired bugs with non-array attachments and not throw loop exceptions", async () => {
      const expiredBugNonArray = createMockBug(
        "999",
        "Old rejected bug",
        "rejected",
      );
      Object.assign(expiredBugNonArray, { attachments: { notAnArray: true } });

      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([expiredBugNonArray]),
      );

      await useCase.purgeExpiredRejectedBugs();

      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "purgeExpiredBugs",
          data: {
            id: "999",
            status: "purged",
            adminId: "",
            // MET-27: the text first reported goes with the purge
            clearOriginalReport: true,
          },
        }),
      );
    });

    it("should return early and do nothing when no expired bugs are found", async () => {
      mockBugRepository.findExpiredRejectedBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([]),
      );

      await useCase.purgeExpiredRejectedBugs();

      expect(logger.info).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("should log audit comment with modified description, category, priority, and target repo", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.description = "Old Desc";
      bug.category = "Editor";
      bug.priority = "low";
      bug.githubRepo = "Old/Repo";
      mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["New/Repo"]);

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(101);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        description: "New Desc",
        category: "Model",
        priority: "high" as const,
        githubRepo: "New/Repo",
        comment: "Approve change",
      });

      await useCase.updateStatus(req);

      // Verify that audit log note shows changes
      expect(mockBugRepository.createNote).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            bugId: "bug-123",
            body: expect.stringContaining(
              "The administrator modified the following fields",
            ),
          }),
        }),
      );
      const noteCall = mockBugRepository.createNote.mock.calls[0]?.[0];
      assert.isDefined(noteCall);
      expect(noteCall.data?.body).toContain(
        '* Description: "Old Desc" -> "New Desc"',
      );
      expect(noteCall.data?.body).toContain('* Category: "Editor" -> "Model"');
      expect(noteCall.data?.body).toContain('* Priority: "low" -> "high"');
      expect(noteCall.data?.body).toContain(
        '* Target repository set to "New/Repo"',
      );
      expect(noteCall.data?.body).toContain(
        '\n\nAdmin Comment: "Approve change"',
      );
    });

    it("sets the component on approval: audit note, issue body and stored value", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.priority = "high";
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(101);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "open",
          adminId: "admin-123",
          priority: "critical" as const,
          component: "microservice",
        }),
      );

      const noteCall = mockBugRepository.createNote.mock.calls[0]?.[0];
      assert.isDefined(noteCall);
      expect(noteCall.data?.body).toContain(
        '* Component: "None" -> "microservice"',
      );
      expect(noteCall.data?.body).toContain('* Priority: "high" -> "critical"');
      const issue = mockIssueTracker.createIssue.mock.calls[0]?.[1];
      expect(issue?.body).toContain("\n*Priority: critical*");
      expect(issue?.body).toContain("\n*Component: Microservice*");
      expect(issue?.labels).toContain("critical");
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            priority: "critical",
            component: "microservice",
          }),
        }),
      );
    });

    it("refuses a component outside the list before touching GitHub", async () => {
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(
          createMockBug("bug-123", "Title", "pending"),
        ),
      );

      const res = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "open",
          adminId: "admin-123",
          component: "kernel",
        }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("should log audit comment with default fallback values when category or priority are initially missing", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.category = undefined;
      Object.assign(bug, { priority: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(101);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        category: "NewCategory",
        priority: "high" as const,
      });

      await useCase.updateStatus(req);

      const noteCall = mockBugRepository.createNote.mock.calls[0]?.[0];
      assert.isDefined(noteCall);
      expect(noteCall.data?.body).toContain(
        '* Category: "None" -> "NewCategory"',
      );
      expect(noteCall.data?.body).toContain('* Priority: "medium" -> "high"');
    });

    it("counts the attachments in the issue without linking them (ADM-N54)", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.priority = "high";
      bug.category = "Model";
      bug.attachments = [
        {
          id: 1,
          filePath: "/file1.jpg",
          fileType: "image/jpeg",
          bugId: "bug-123",
        },
        { id: 2, filePath: "/purged", fileType: "image/png", bugId: "bug-123" }, // Should skip purged
        { id: 3, filePath: "/file2.png", fileType: "", bugId: "bug-123" }, // Should default to unknown type
      ];

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(102);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);

      expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        {
          title: "Title",
          body: expect.stringContaining("### Attachments"),
          labels: expect.arrayContaining(["bug", "model", "high"]),
        },
        "token",
      );

      const calledBody = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
      // The purged file is not counted; no address of a stored file
      expect(calledBody).toContain(
        "2 attachments are kept in VariaMos with this bug report, for its administrators.",
      );
      expect(calledBody).not.toContain("file1.jpg");
      expect(calledBody).not.toContain("/uploads");
      expect(calledBody).not.toContain("/purged");
      expect(calledBody).toContain("*Approved by an administrator*");
    });

    it("should not format attachments section if attachments array is empty", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.attachments = [];

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(102);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);

      const calledBody = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
      expect(calledBody).not.toContain("### Attachments");
    });

    it("should return error if createIssue returns null", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(null);

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("should return error if resolveGitHubToken fails", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("GitHub integration token is not configured.");
    });

    it("should close GitHub issue when status is closed", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.closeIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "token",
      );
    });

    it("should reopen GitHub issue when status is changed to open and it has an issue number", async () => {
      const bug = createMockBug("bug-123", "Title", "closed");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.reopenIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "token",
      );
    });

    it("should fail update if request data is missing", async () => {
      const req = new RequestModel<{
        id: string;
        status: string;
        adminId: string;
      }>("tx-1", undefined);
      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Request data is required.");
    });

    it("should fail update if bug ID is missing", async () => {
      const req = new RequestModel("tx-1", {
        id: "",
        status: "open",
        adminId: "admin-123",
      });
      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Bug ID and status are required.");
    });

    it("should fail update if status is missing", async () => {
      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "",
        adminId: "admin-123",
      });
      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Bug ID and status are required.");
    });

    it("should fail update if title is updated to empty string (validation fails)", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        title: "",
      });

      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Bug title cannot be empty.");
    });

    it("should fail update if description is updated to empty string (validation fails)", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        description: "",
      });

      const res = await useCase.updateStatus(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("Bug description cannot be empty.");
    });

    it("should log audit comment with only modified title when only title changes", async () => {
      const bug = createMockBug("bug-123", "Old Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(100);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        title: "New Title",
      });

      await useCase.updateStatus(req);

      expect(mockBugRepository.createNote).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            bugId: "bug-123",
            body: expect.stringContaining(
              '* Title: "Old Title" -> "New Title"',
            ),
          }),
        }),
      );
      const noteCall = mockBugRepository.createNote.mock.calls[0]?.[0];
      assert.isDefined(noteCall);
      expect(noteCall.data?.body).not.toContain("Description:");
      expect(noteCall.data?.body).not.toContain("Category:");
      expect(noteCall.data?.body).not.toContain("Priority:");
      expect(noteCall.data?.body).not.toContain("Target repository");
    });

    it("should not log audit comment fields that have not changed value", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.description = "Desc";
      bug.category = "Editor";
      bug.priority = "medium";
      bug.githubRepo = "VariaMos/VariaMosAdmin";

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(100);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        title: "Title",
        description: "Desc",
        category: "Editor",
        priority: "medium" as const,
        githubRepo: "VariaMos/VariaMosAdmin",
      });

      await useCase.updateStatus(req);

      expect(mockBugRepository.createNote).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            bugId: "bug-123",
            body: expect.stringContaining(
              "The fields were not modified by the administrator.",
            ),
          }),
        }),
      );
    });

    it("should not call createIssue when status is closed, resolved, or not open", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    });

    it("should not call createIssue when bug already has gitIssueNumber", async () => {
      const bug = createMockBug("bug-123", "Title", "closed");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockIssueTracker.reopenIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "token",
      );
    });

    it("should not call createIssue when bug has no githubRepo defined", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      Object.assign(bug, { githubRepo: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    });

    it("should precisely format issueBody with provided and default values when pushing to GitHub", async () => {
      const bug = createMockBug("bug-123", "My Bug Title", "pending");
      Object.assign(bug, { description: undefined, reporterEmail: undefined });
      bug.priority = "high";
      bug.category = "Editor";

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(105);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
        comment: "This is a comment",
      });

      await useCase.updateStatus(req);

      expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        {
          title: "My Bug Title",
          body: expect.stringContaining("No description provided."),
          labels: expect.any(Array),
        },
        "token",
      );

      const calledBody = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
      expect(calledBody).toContain("*Reported by a guest*");
      expect(calledBody).toContain(
        '*Approved by an administrator (Comment: "This is a comment")*',
      );
      expect(calledBody).toContain("*Priority: high*");
      expect(calledBody).toContain("*Category: Editor*");
    });

    it("refuses to approve a bug whose repository is missing from GITHUB_MANAGED_REPOS", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.githubRepo = "someone-else/their-repo";
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const res = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "open",
          adminId: "admin-123",
        }),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe("This repository is not managed by VariaMos.");
      expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("refuses an approval that moves the bug to a repository outside the list", async () => {
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(
          createMockBug("bug-123", "Title", "pending"),
        ),
      );

      const res = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "open",
          adminId: "admin-123",
          githubRepo: "someone-else/their-repo",
        }),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    });

    it("writes no email address in the issue of an approved bug reported from an account", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      bug.createdById = "user-1";
      bug.reporterEmail = "reporter@test.com";
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(106);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "open",
          adminId: "admin-123",
        }),
      );

      const body = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
      expect(body).toContain("*Reported from VariaMos*");
      expect(body).toContain("*Approved by an administrator*");
      expect(body).not.toContain("@");
    });

    it("should build issueBody without priority and category sections if they are missing on the bug", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      Object.assign(bug, { priority: undefined });
      bug.category = undefined;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(100);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);

      const calledBody = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
      expect(calledBody).not.toContain("Priority:");
      expect(calledBody).not.toContain("Category:");
    });

    it("should pass the correct gitIssueNumber and githubHtmlUrl to updateStatus on repository", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(777);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);

      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gitIssueNumber: 777,
            githubHtmlUrl:
              "https://github.com/VariaMos/VariaMosAdmin/issues/777",
          }),
        }),
      );
    });

    it("should not create any note when status is closed", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockBugRepository.createNote).not.toHaveBeenCalled();
    });

    it("keeps the status when GitHub refuses to close the issue", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.closeIssue.mockResolvedValue(false);

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      const result = await useCase.updateStatus(req);
      expect(result.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("should not invoke closeIssue or reopenIssue if bug githubRepo is missing", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;
      Object.assign(bug, { githubRepo: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.closeIssue).not.toHaveBeenCalled();
    });

    it("should not invoke closeIssue or reopenIssue if issue number is missing", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      Object.assign(bug, { gitIssueNumber: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.closeIssue).not.toHaveBeenCalled();
      expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
    });

    it("closes the issue before saving when a bug in progress is resolved", async () => {
      const bug = createMockBug("bug-123", "Title", "in_progress");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.closeIssue.mockResolvedValue(true);

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "resolved",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.closeIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "token",
      );
      expect(mockIssueTracker.removeLabel).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "in progress",
        "token",
      );
      expect(mockIssueTracker.reopenIssue).not.toHaveBeenCalled();
      expect(
        mockIssueTracker.closeIssue.mock.invocationCallOrder[0],
      ).toBeLessThan(
        // NaN fails the comparison when the status was never updated
        mockBugRepository.updateStatus.mock.invocationCallOrder[0] ??
          Number.NaN,
      );
    });

    /**
     * EV-145, MET-03: another repository would act on the issue of the same
     * number there, then point the bug at it.
     */
    it("refuses to move the issue of a published bug to another repository", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 12;
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.closeIssue.mockResolvedValue(true);

      const res = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "closed",
          adminId: "admin-123",
          githubRepo: "Other/Repo",
        }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe(
        "The repository of a bug already published on GitHub cannot change.",
      );
      expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
      expect(mockIssueTracker.closeIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
    });

    it("accepts the repository a published bug already has", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 12;
      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.closeIssue.mockResolvedValue(true);

      const res = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "closed",
          adminId: "admin-123",
          githubRepo: "VariaMos/VariaMosAdmin",
        }),
      );

      expect(res.errorCode).toBeUndefined();
      expect(mockIssueTracker.closeIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        12,
        "token",
      );
    });

    it("labels the open issue of a bug put in progress, without reopening it", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "in_progress",
          adminId: "admin-123",
        }),
      );

      expect(mockIssueTracker.addLabels).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        ["in progress"],
        "token",
      );
      expect(mockIssueTracker.closeIssue).not.toHaveBeenCalled();
      expect(mockIssueTracker.reopenIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "tx-1",
          data: expect.objectContaining({
            id: "bug-123",
            status: "in_progress",
            adminId: "admin-123",
          }),
        }),
      );
    });

    it("reopens the issue of a resolved bug put back in progress", async () => {
      const bug = createMockBug("bug-123", "Title", "resolved");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.reopenIssue.mockResolvedValue(true);

      await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "in_progress",
          adminId: "admin-123",
        }),
      );

      expect(mockIssueTracker.reopenIssue).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        "token",
      );
      expect(mockIssueTracker.addLabels).toHaveBeenCalledWith(
        "VariaMos/VariaMosAdmin",
        500,
        ["in progress"],
        "token",
      );
    });

    it("refuses a change outside the allowed transitions", async () => {
      const bug = createMockBug("bug-123", "Title", "closed");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const result = await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "in_progress",
          adminId: "admin-123",
        }),
      );

      expect(result.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(result.message).toBe(
        'A bug cannot go from "closed" to "in_progress".',
      );
      expect(mockBugRepository.updateStatus).not.toHaveBeenCalled();
      expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
      expect(mockJournal.record).not.toHaveBeenCalled();
    });

    it("records the change of status in the activity journal", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      await useCase.updateStatus(
        new RequestModel("tx-1", {
          id: "bug-123",
          status: "in_progress",
          adminId: "admin-123",
        }),
      );

      expect(mockJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "admin-123",
          action: "bug.status.update",
          entityType: "bug",
          entityId: "bug-123",
          outcome: "success",
          before: { status: "open" },
          after: { status: "in_progress" },
        }),
      );
    });

    it("should not reopen GitHub issue if changing status to open but issue number is missing", async () => {
      const bug = createMockBug("bug-123", "Title", "closed");
      Object.assign(bug, { gitIssueNumber: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open",
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.reopenIssue).not.toHaveBeenCalled();
    });

    it("should not create any note when status is closed even if fields are modified", async () => {
      const bug = createMockBug("bug-123", "Title", "open");
      bug.gitIssueNumber = 500;

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "closed" as const,
        adminId: "admin-123",
        title: "Changed Title",
      });

      await useCase.updateStatus(req);
      expect(mockBugRepository.createNote).not.toHaveBeenCalled();
    });

    it("should not call reopenIssue when status is open and it was just created (issue number not pre-existing)", async () => {
      const bug = createMockBug("bug-123", "Title", "pending");
      Object.assign(bug, { gitIssueNumber: undefined });

      mockBugRepository.findById.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(100);
      mockBugRepository.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(bug),
      );

      const req = new RequestModel("tx-1", {
        id: "bug-123",
        status: "open" as const,
        adminId: "admin-123",
      });

      await useCase.updateStatus(req);
      expect(mockIssueTracker.reopenIssue).not.toHaveBeenCalled();
    });
  });

  describe("rejectBug errors", () => {
    it("should return error if reject request data is missing", async () => {
      const req = new RequestModel<{ id: string; adminId: string }>(
        "tx-1",
        undefined,
      );
      const res = await useCase.rejectBug(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("should return error if reject request bug ID is missing", async () => {
      const req = new RequestModel("tx-1", { id: "", adminId: "admin-123" });
      const res = await useCase.rejectBug(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });

  describe("restoreBug errors", () => {
    it("should return error if restore request data is missing", async () => {
      const req = new RequestModel<{ id: string; adminId: string }>(
        "tx-1",
        undefined,
      );
      const res = await useCase.restoreBug(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });

    it("should return error if restore request bug ID is missing", async () => {
      const req = new RequestModel("tx-1", { id: "", adminId: "admin-123" });
      const res = await useCase.restoreBug(req);
      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });

  describe("purgeExpiredRejectedBugs errors", () => {
    it("lets an exception through, for its background task to count", async () => {
      mockBugRepository.findExpiredRejectedBugs.mockImplementation(() => {
        throw new Error("Purge Failed");
      });

      await expect(useCase.purgeExpiredRejectedBugs()).rejects.toThrow(
        "Purge Failed",
      );
    });
  });
});
