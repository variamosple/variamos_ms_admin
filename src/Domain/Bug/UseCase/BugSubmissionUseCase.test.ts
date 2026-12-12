import { type MockProxy, mock } from "vitest-mock-extended";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { IBugRepository } from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import { BugSubmissionUseCase } from "./BugSubmissionUseCase.js";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const HTML_BYTES = new TextEncoder().encode("<html><script>alert(1)</script>");

// The repository reads the account with its state; an open one reports
const openUser = () => User.builder().setIsEnabled(true).setIsDeleted(false);

// A moderator of the reports: the only account that publishes directly
const moderator = () => openUser().setPermissions(["bugs::update"]);

describe("BugSubmissionUseCase", () => {
  let useCase: BugSubmissionUseCase;
  let mockBugRepository: MockProxy<IBugRepository>;
  let mockUserRepository: MockProxy<IUserRepository>;
  let mockIssueTracker: MockProxy<IIssueTrackerService>;
  let mockGithubConfig: MockProxy<IBugTrackerConfig>;
  let mockTokenResolver: MockProxy<IGitHubTokenProvider>;
  let mockStorageService: MockProxy<IStorageService>;
  let logger: MockProxy<ILogger>;

  beforeEach(() => {
    mockBugRepository = mock<IBugRepository>();
    // No report like it was just sent (ADM-N39)
    mockBugRepository.findRecentDuplicate.mockResolvedValue(
      new ResponseModel<Bug>("tx"),
    );
    mockUserRepository = mock<IUserRepository>();
    mockIssueTracker = mock<IIssueTrackerService>();
    mockGithubConfig = mock<IBugTrackerConfig>();
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue([
      "VariaMos/VariaMosAdmin",
    ]);
    mockTokenResolver = mock<IGitHubTokenProvider>();
    mockStorageService = mock<IStorageService>();
    mockStorageService.saveFile.mockResolvedValue("/uploads/generated.png");
    logger = mock<ILogger>();
    useCase = new BugSubmissionUseCase({
      bugRepository: mockBugRepository,
      userRepository: mockUserRepository,
      issueTrackerService: mockIssueTracker,
      githubConfig: mockGithubConfig,
      tokenResolver: mockTokenResolver,
      storageService: mockStorageService,
      logger,
    });
  });

  it("should successfully create a local bug for a guest", async () => {
    const bug = Bug.builder()
      .setId("bug-123")
      .setTitle("Guest Bug")
      .setDescription("Test Desc")
      .setPriority("medium")
      .setCategory("Editor")
      .setStatus("pending")
      .build();

    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(bug),
    );

    const req = new RequestModel("tx-1", {
      title: "Guest Bug",
      description: "Test Desc",
      priority: "medium" as const,
      category: "Editor",
      reporterEmail: "guest@test.com",
    });

    const res = await useCase.createBug(req);

    expect(res.data).toBe(bug);
    expect(mockBugRepository.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          title: "Guest Bug",
          reporterEmail: "guest@test.com",
          status: "pending",
          logComment: "Bug submitted locally by guest.",
        }),
      }),
    );
    // Ids and status only, never the address or the description
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "Bug bug-123 submitted (pending) by a guest.",
    );
  });

  it("should successfully push a bug to GitHub for an admin", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("github-token-abc");
    mockIssueTracker.createIssue.mockResolvedValue(42);

    const bug = Bug.builder()
      .setId("bug-456")
      .setTitle("GitHub Issue Bug")
      .setDescription("Test Desc")
      .setPriority("high")
      .setCategory("Model")
      .setStatus("open")
      .setGitIssueNumber(42)
      .setGithubHtmlUrl("https://github.com/VariaMos/VariaMosAdmin/issues/42")
      .build();

    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(bug),
    );

    const req = new RequestModel("tx-1", {
      title: "GitHub Issue Bug",
      description: "Test Desc",
      priority: "high" as const,
      category: "Model",
      createdById: "admin-123",
      githubRepo: "VariaMos/VariaMosAdmin",
    });

    const res = await useCase.createBug(req);

    expect(res.data).toBe(bug);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "Bug bug-456 submitted (open) by user admin-123.",
    );
    expect(mockTokenResolver.resolveGitHubToken).toHaveBeenCalledWith(
      "VariaMos/VariaMosAdmin",
    );
    expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
      "VariaMos/VariaMosAdmin",
      {
        title: "GitHub Issue Bug",
        body: "Test Desc\n\n---\n*Reported directly by Admin*\n*Priority: high*\n*Category: Model*",
        labels: ["bug", "model", "high"],
      },
      "github-token-abc",
    );
    expect(mockBugRepository.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          title: "GitHub Issue Bug",
          status: "open",
          gitIssueNumber: 42,
          githubHtmlUrl: "https://github.com/VariaMos/VariaMosAdmin/issues/42",
          logComment: "Bug submitted directly to GitHub by admin.",
        }),
      }),
    );
  });

  it("writes a critical severity and the component in the issue, and stores them", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(
        moderator().setId("admin-123").setEmail("admin@test.com").build(),
      ),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("github-token-abc");
    mockIssueTracker.createIssue.mockResolvedValue(42);
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(
        Bug.builder().setTitle("Crash").build(),
      ),
    );

    await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Crash",
        description: "On save",
        priority: "critical" as const,
        category: "Model",
        component: "admin",
        createdById: "admin-123",
        githubRepo: "VariaMos/VariaMosAdmin",
      }),
    );

    expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
      "VariaMos/VariaMosAdmin",
      {
        title: "Crash",
        body: "On save\n\n---\n*Reported directly by Admin*\n*Priority: critical*\n*Category: Model*\n*Component: Administration interface*",
        labels: ["bug", "model", "critical"],
      },
      "github-token-abc",
    );
    expect(mockBugRepository.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          priority: "critical",
          component: "admin",
        }),
      }),
    );
  });

  it("refuses a component outside the list before anything is stored", async () => {
    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Crash",
        description: "On save",
        priority: "high" as const,
        category: "Model",
        component: "kernel",
        reporterEmail: "guest@test.com",
      }),
    );

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe(
      "Bug component must be one of: language, model, microservice, admin, other.",
    );
    expect(mockBugRepository.createBug).not.toHaveBeenCalled();
  });

  it("should return error if request data is missing", async () => {
    const req = new RequestModel<{
      title: string;
      description: string;
      priority: "low" | "medium" | "high";
      category: string;
    }>("tx-1");
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("Request data is required.");
  });

  it("should return error if title, description, or category is missing", async () => {
    const req = new RequestModel("tx-1", {
      title: "",
      description: "Desc",
      category: "Editor",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("Title, description and category are required.");
  });

  it("should return error if priority format is invalid", async () => {
    const invalidPriority: string = "urgent";
    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "Editor",
      priority: invalidPriority as "low" | "medium" | "high",
      reporterEmail: "test@test.com",
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe(
      "Bug priority must be one of: low, medium, high, critical.",
    );
  });

  it("should return error if category is invalid", async () => {
    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "InvalidCategory",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toContain("Invalid category selected");
  });

  it("should return error if reporter email is missing for guest", async () => {
    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "Editor",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe(
      "An email address is required for guest bug submissions.",
    );
  });

  it.each([
    ["disabled", false, false],
    ["deleted", true, true],
  ])(
    "reports as a guest for a %s account, without its address",
    async (_, isEnabled, isDeleted) => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          User.builder()
            .setId("admin-123")
            .setEmail("closed@test.com")
            .setIsEnabled(isEnabled)
            .setIsDeleted(isDeleted)
            .build(),
        ),
      );

      const res = await useCase.createBug(
        new RequestModel("tx-1", {
          title: "Title",
          description: "Desc",
          category: "Editor",
          createdById: "admin-123",
          priority: "medium" as const,
        }),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe("Reporter email could not be resolved.");
      expect(mockBugRepository.createBug).not.toHaveBeenCalled();
    },
  );

  it("should return error if reporter email cannot be resolved for admin", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(null),
    );

    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("Reporter email could not be resolved.");
  });

  it("refuses a repository missing from GITHUB_MANAGED_REPOS, before any file or GitHub call", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(
        moderator().setId("admin-123").setEmail("admin@test.com").build(),
      ),
    );

    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Title",
        description: "Desc",
        category: "Editor",
        createdById: "admin-123",
        githubRepo: "someone-else/their-repo",
        priority: "medium" as const,
        file: {
          content: Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          ]),
          originalName: "shot.png",
        },
      }),
    );

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("This repository is not managed by VariaMos.");
    expect(mockStorageService.saveFile).not.toHaveBeenCalled();
    expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
    expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    expect(mockBugRepository.createBug).not.toHaveBeenCalled();
  });

  it("publishes nowhere when GITHUB_MANAGED_REPOS is empty", async () => {
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue([]);

    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Title",
        description: "Desc",
        category: "Editor",
        reporterEmail: "guest@test.com",
        githubRepo: "VariaMos/VariaMosAdmin",
        priority: "medium" as const,
      }),
    );

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    expect(mockBugRepository.createBug).not.toHaveBeenCalled();
  });

  it("keeps the report pending when the session has no account in the database", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1"),
    );
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(
        Bug.builder().setId("bug-guest").setStatus("pending").build(),
      ),
    );

    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Title",
        description: "Desc",
        category: "Editor",
        createdById: "guest-session-id",
        reporterEmail: "guest@test.com",
        githubRepo: "VariaMos/VariaMosAdmin",
        priority: "medium" as const,
      }),
    );

    expect(res.errorCode).toBeUndefined();
    expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
    expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
    expect(mockBugRepository.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "pending",
          createdById: "",
          logComment: "Bug submitted locally by guest.",
        }),
      }),
    );
  });

  it("writes no email address in the body of a directly published issue", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(
        moderator().setId("admin-123").setEmail("admin@test.com").build(),
      ),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.createIssue.mockResolvedValue(7);
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(
        Bug.builder().setId("bug-7").build(),
      ),
    );

    await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Title",
        description: "Desc",
        category: "Editor",
        createdById: "admin-123",
        githubRepo: "VariaMos/VariaMosAdmin",
        priority: "medium" as const,
      }),
    );

    const body = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
    expect(body).toBeDefined();
    expect(body).not.toContain("@");
  });

  it("should return error if GitHub token resolution fails", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("");

    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      githubRepo: "VariaMos/VariaMosAdmin",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe(
      "The GitHub App is not configured or could not sign in.",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "Bug submission refused: no GitHub App token for VariaMos/VariaMosAdmin.",
    );
  });

  it("should return error if pushing to GitHub fails", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.createIssue.mockResolvedValue(null);

    const req = new RequestModel("tx-1", {
      title: "Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      githubRepo: "VariaMos/VariaMosAdmin",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);
    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toContain("Failed to push bug to GitHub repository");
    expect(logger.warn).toHaveBeenCalledWith(
      "Bug submission refused: the issue could not be created on VariaMos/VariaMosAdmin.",
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("mentions the attachment in the issue without its address (ADM-N54)", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.createIssue.mockResolvedValue(100);

    const bug = Bug.builder().setId("bug-file").build();
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(bug),
    );

    const req = new RequestModel("tx-1", {
      title: "Bug Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      githubRepo: "VariaMos/VariaMosAdmin",
      file: { content: PNG_BYTES, originalName: "test.png" },
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);

    expect(res.data).toBe(bug);
    expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
      "VariaMos/VariaMosAdmin",
      {
        title: "Bug Title",
        body: expect.stringContaining(
          "1 attachment is kept in VariaMos with this bug report, for its administrators.",
        ),
        labels: expect.any(Array),
      },
      "token",
    );
    const body = mockIssueTracker.createIssue.mock.calls[0]?.[1].body;
    expect(body).not.toContain("/uploads/");
  });

  it("should handle local submission by an admin user when githubRepo is not provided", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );

    const bug = Bug.builder().setId("bug-local-admin").build();
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(bug),
    );

    const req = new RequestModel("tx-1", {
      title: "Bug Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      priority: "medium" as const,
    });
    const res = await useCase.createBug(req);

    expect(res.data).toBe(bug);
    expect(mockBugRepository.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "pending",
          logComment: "Bug submitted locally by user.",
        }),
      }),
    );
  });

  it("should handle bug submission when priority is not specified", async () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(adminUser),
    );
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.createIssue.mockResolvedValue(101);

    const bug = Bug.builder().setId("bug-no-priority").build();
    mockBugRepository.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-1").withResponse(bug),
    );

    const reqData: {
      title: string;
      description: string;
      category: string;
      createdById: string;
      githubRepo: string;
      priority?: "low" | "medium" | "high";
    } = {
      title: "Bug Title",
      description: "Desc",
      category: "Editor",
      createdById: "admin-123",
      githubRepo: "VariaMos/VariaMosAdmin",
      priority: undefined,
    };

    const req = new RequestModel(
      "tx-1",
      reqData as {
        title: string;
        description: string;
        priority: "low" | "medium" | "high";
        category: string;
        githubRepo?: string;
        createdById?: string;
      },
    );
    const res = await useCase.createBug(req);

    expect(res.data).toBe(bug);
    expect(mockIssueTracker.createIssue).toHaveBeenCalledWith(
      "VariaMos/VariaMosAdmin",
      {
        title: "Bug Title",
        body: "Desc\n\n---\n*Reported directly by Admin*\n*Category: Editor*",
        labels: ["bug", "editor"],
      },
      "token",
    );
  });

  describe("file attachments", () => {
    const adminUser = moderator()
      .setId("admin-123")
      .setEmail("admin@test.com")
      .setUser("admin")
      .setName("Admin User")
      .build();

    const requestWithFile = (
      file: { content: Uint8Array; originalName: string },
      githubRepo?: string,
    ) =>
      new RequestModel("tx-1", {
        title: "Bug Title",
        description: "Desc",
        category: "Editor",
        createdById: "admin-123",
        githubRepo,
        file,
        priority: "medium" as const,
      });

    beforeEach(() => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(adminUser),
      );
    });

    it("should store the file with the detected type and record its path", async () => {
      mockBugRepository.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(
          Bug.builder().setId("bug-file").build(),
        ),
      );

      await useCase.createBug(
        requestWithFile({ content: PNG_BYTES, originalName: "page.html" }),
      );

      expect(mockStorageService.saveFile).toHaveBeenCalledWith(
        PNG_BYTES,
        "png",
      );
      expect(mockBugRepository.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            resolvedFile: {
              filePath: "/uploads/generated.png",
              fileType: "image/png",
            },
          }),
        }),
      );
      expect(mockStorageService.deleteFile).not.toHaveBeenCalled();
    });

    it("should refuse an unsupported file type before storing anything", async () => {
      const res = await useCase.createBug(
        requestWithFile({ content: HTML_BYTES, originalName: "image.png" }),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(res.message).toBe(
        "Unsupported file type. Allowed: PNG, JPEG, GIF, WebP, PDF, TXT, LOG.",
      );
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
      expect(mockBugRepository.createBug).not.toHaveBeenCalled();
    });

    it("should not store the file when the request is otherwise invalid", async () => {
      const res = await useCase.createBug(
        new RequestModel("tx-1", {
          title: "Title",
          description: "Desc",
          category: "Editor",
          priority: "medium" as const,
          file: { content: PNG_BYTES, originalName: "test.png" },
        }),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
    });

    it("should delete the stored file when the GitHub push fails", async () => {
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(null);

      const res = await useCase.createBug(
        requestWithFile(
          { content: PNG_BYTES, originalName: "test.png" },
          "VariaMos/VariaMosAdmin",
        ),
      );

      expect(res.errorCode).toBe("INVALID_INPUT");
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/generated.png",
      );
    });

    it("should delete the stored file when the bug cannot be recorded", async () => {
      mockBugRepository.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Database down",
        ),
      );

      const res = await useCase.createBug(
        requestWithFile({ content: PNG_BYTES, originalName: "test.png" }),
      );

      expect(res.errorCode).toBe("SYSTEM_ERROR");
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/generated.png",
      );
    });

    it("should delete the stored file and rethrow when recording throws", async () => {
      mockBugRepository.createBug.mockRejectedValue(
        new Error("Connection lost"),
      );

      await expect(
        useCase.createBug(
          requestWithFile({ content: PNG_BYTES, originalName: "test.png" }),
        ),
      ).rejects.toThrow("Connection lost");
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        "/uploads/generated.png",
      );
    });
  });

  it("refuses a guest's malformed address before anything is stored (EV-47)", async () => {
    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Crash",
        description: "On save",
        priority: "high" as const,
        category: "Editor",
        reporterEmail: "guest-at-test",
      }),
    );

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("Invalid email format.");
    expect(mockBugRepository.createBug).not.toHaveBeenCalled();
  });

  it("does not take a malformed address for a closed account (EV-47)", async () => {
    mockUserRepository.findSessionUser.mockResolvedValue(
      new ResponseModel<User>("tx-1").withResponse(
        User.builder()
          .setId("admin-123")
          .setEmail("closed@test.com")
          .setIsEnabled(false)
          .setIsDeleted(false)
          .build(),
      ),
    );

    const res = await useCase.createBug(
      new RequestModel("tx-1", {
        title: "Title",
        description: "Desc",
        category: "Editor",
        createdById: "admin-123",
        reporterEmail: "not-an-address",
        priority: "medium" as const,
      }),
    );

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("Reporter email could not be resolved.");
    expect(mockBugRepository.createBug).not.toHaveBeenCalled();
  });

  /**
   * EV-145, MET-02, FEA-02: a public issue is opened only by a moderator of
   * the reports; any other account's report waits for an approval, even
   * when it names a managed repository.
   */
  describe("direct publication, moderators only", () => {
    const report = (createdById?: string) =>
      new RequestModel("tx-1", {
        title: "Spam",
        description: "Visit https://example.invalid @org/team",
        priority: "high" as const,
        category: "Editor",
        createdById,
        reporterEmail: "someone@test.com",
        githubRepo: "VariaMos/VariaMosAdmin",
      });

    beforeEach(() => {
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
      mockIssueTracker.createIssue.mockResolvedValue(7);
      mockBugRepository.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-1").withResponse(
          Bug.builder().setId("b1").setTitle("Spam").build(),
        ),
      );
    });

    const expectPendingWithoutIssue = () => {
      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockTokenResolver.resolveGitHubToken).not.toHaveBeenCalled();
      expect(mockBugRepository.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "pending",
            // The moderator chooses the repository on approval
            githubRepo: undefined,
            gitIssueNumber: undefined,
            logComment: "Bug submitted locally by user.",
          }),
        }),
      );
    };

    it.each([
      ["no permission", []],
      ["only bugs::query", ["bugs::query"]],
    ])("keeps the report of an account with %s pending", async (_, held) => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          openUser()
            .setId("user-1")
            .setEmail("user@test.com")
            .setPermissions(held)
            .build(),
        ),
      );

      const res = await useCase.createBug(report("user-1"));

      expect(res.errorCode).toBeUndefined();
      expectPendingWithoutIssue();
    });

    it("keeps the report pending when the permissions are not read", async () => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          openUser().setId("user-1").setEmail("user@test.com").build(),
        ),
      );

      const res = await useCase.createBug(report("user-1"));

      expect(res.errorCode).toBeUndefined();
      expectPendingWithoutIssue();
    });

    it("keeps the report of a closed moderator account pending", async () => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          User.builder()
            .setId("mod-1")
            .setEmail("mod@test.com")
            .setIsEnabled(false)
            .setIsDeleted(false)
            .setPermissions(["bugs::update"])
            .build(),
        ),
      );

      await useCase.createBug(report("mod-1"));

      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "pending",
            githubRepo: undefined,
          }),
        }),
      );
    });

    it("keeps a guest's report pending", async () => {
      await useCase.createBug(report());

      expect(mockIssueTracker.createIssue).not.toHaveBeenCalled();
      expect(mockBugRepository.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "pending",
            githubRepo: undefined,
          }),
        }),
      );
    });

    it("publishes a moderator's report, its links and mentions made inert", async () => {
      mockUserRepository.findSessionUser.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          moderator().setId("mod-1").setEmail("mod@test.com").build(),
        ),
      );

      await useCase.createBug(report("mod-1"));

      const [repo, content] = mockIssueTracker.createIssue.mock.calls[0] ?? [];
      expect(repo).toBe("VariaMos/VariaMosAdmin");
      expect(content?.body).toMatch(
        /^Visit https:\u200B\/\/example\.invalid @\u200Borg\/team\n/,
      );
      expect(mockBugRepository.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "open",
            githubRepo: "VariaMos/VariaMosAdmin",
            gitIssueNumber: 7,
          }),
        }),
      );
    });

    // EV-145, FEA-22: the issue is opened before the bug is written
    describe("an issue no bug records", () => {
      beforeEach(() => {
        mockUserRepository.findSessionUser.mockResolvedValue(
          new ResponseModel<User>("tx-1").withResponse(
            moderator().setId("mod-1").setEmail("mod@test.com").build(),
          ),
        );
        mockBugRepository.createBug.mockResolvedValue(
          new ResponseModel<Bug>("tx-1").withError(
            DomainErrorCodes.SYSTEM_ERROR,
            "Internal server error",
          ),
        );
      });

      it("is closed again when the bug is not saved", async () => {
        mockIssueTracker.closeIssue.mockResolvedValue(true);

        const res = await useCase.createBug(report("mod-1"));

        expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
        expect(mockIssueTracker.closeIssue).toHaveBeenCalledWith(
          "VariaMos/VariaMosAdmin",
          7,
          expect.any(String),
        );
      });

      it("is logged with its number when it stays open", async () => {
        mockIssueTracker.closeIssue.mockResolvedValue(false);

        const res = await useCase.createBug(report("mod-1"));

        expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
        expect(logger.err).toHaveBeenCalledWith(
          "Bug not saved: its issue VariaMos/VariaMosAdmin#7 is left open.",
        );
      });
    });
  });

  describe("the same report sent twice (EV-145, MET-20)", () => {
    const report = (file?: { content: Uint8Array; originalName: string }) =>
      new RequestModel("tx", {
        title: "Crash",
        description: "It crashes",
        priority: "medium" as const,
        category: "Editor",
        reporterEmail: "guest@test.com",
        file,
      });
    const stored = (id: string, attachments: number) =>
      Bug.builder()
        .setId(id)
        .setTitle("Crash")
        .setStatus("pending")
        .setAttachments(
          Array.from({ length: attachments }, (_, i) => ({
            id: i + 1,
            bugId: id,
            filePath: "/uploads/generated.png",
            fileType: "image/png",
          })),
        )
        .build();

    it("records one bug for two sends at once", async () => {
      // The database as the two sends see it: the first one's bug, once
      // recorded, is the duplicate the second one finds
      let recorded: Bug | undefined;
      mockBugRepository.findRecentDuplicate.mockImplementation(async () =>
        new ResponseModel<Bug>("tx").withResponse(recorded as Bug),
      );
      mockBugRepository.createBug.mockImplementation(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        recorded = stored("bug-1", 0);
        return new ResponseModel<Bug>("tx").withResponse(recorded);
      });

      const [first, second] = await Promise.all([
        useCase.createBug(report()),
        useCase.createBug(report()),
      ]);

      expect(mockBugRepository.createBug).toHaveBeenCalledTimes(1);
      expect(first.data?.id).toBe("bug-1");
      expect(second.data?.id).toBe("bug-1");
    });

    it("records the second send that brings the file the first lacked", async () => {
      mockBugRepository.findRecentDuplicate.mockResolvedValue(
        new ResponseModel<Bug>("tx").withResponse(stored("bug-1", 0)),
      );
      mockBugRepository.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx").withResponse(stored("bug-2", 1)),
      );

      const res = await useCase.createBug(
        report({ content: PNG_BYTES, originalName: "shot.png" }),
      );

      expect(res.data?.id).toBe("bug-2");
      expect(mockStorageService.saveFile).toHaveBeenCalledWith(
        PNG_BYTES,
        "png",
      );
    });

    it("answers with the first bug when it already has its file", async () => {
      mockBugRepository.findRecentDuplicate.mockResolvedValue(
        new ResponseModel<Bug>("tx").withResponse(stored("bug-1", 1)),
      );

      const res = await useCase.createBug(
        report({ content: PNG_BYTES, originalName: "shot.png" }),
      );

      expect(res.data?.id).toBe("bug-1");
      expect(mockBugRepository.createBug).not.toHaveBeenCalled();
      expect(mockStorageService.saveFile).not.toHaveBeenCalled();
    });

    it("keeps the answer of a failed submission when its file cannot be removed", async () => {
      mockBugRepository.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "db down",
        ),
      );
      mockStorageService.deleteFile.mockRejectedValue(new Error("EROFS"));

      const res = await useCase.createBug(
        report({ content: PNG_BYTES, originalName: "shot.png" }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(logger.err).toHaveBeenCalledWith(
        "Stored file /uploads/generated.png kept without its bug: EROFS",
      );
    });
  });
});
