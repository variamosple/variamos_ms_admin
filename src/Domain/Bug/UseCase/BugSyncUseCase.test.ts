import { type MockProxy, mock } from "vitest-mock-extended";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { IBugQueryRepository } from "#src/Domain/Bug/Repository/IBugQueryRepository.js";
import type { IBugRepository } from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { INTERNAL_ERROR_MESSAGE } from "#src/Domain/Core/Error/InternalErrorMessage.js";
import type {
  GitHubIssueLabel,
  IIssueTrackerService,
} from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { BugSyncUseCase } from "./BugSyncUseCase.js";

describe("BugSyncUseCase", () => {
  let useCase: BugSyncUseCase;
  let logger: MockProxy<ILogger>;
  let mockBugRepository: MockProxy<IBugRepository & IBugQueryRepository>;
  let mockIssueTracker: MockProxy<IIssueTrackerService>;
  let mockGithubConfig: MockProxy<IBugTrackerConfig>;
  let mockTokenResolver: MockProxy<IGitHubTokenProvider>;
  let mockJournal: MockProxy<IActivityJournal>;

  beforeEach(() => {
    logger = mock<ILogger>();
    mockBugRepository = mock<IBugRepository & IBugQueryRepository>();
    mockIssueTracker = mock<IIssueTrackerService>();
    mockGithubConfig = mock<IBugTrackerConfig>();
    mockTokenResolver = mock<IGitHubTokenProvider>();
    mockJournal = mock<IActivityJournal>();
    useCase = new BugSyncUseCase({
      repositories: { bugs: mockBugRepository, queries: mockBugRepository },
      issueTrackerService: mockIssueTracker,
      githubConfig: mockGithubConfig,
      tokenResolver: mockTokenResolver,
      logger,
      journal: mockJournal,
    });
    // No local bug yet for the synchronized repositories
    mockBugRepository.queryBugs.mockResolvedValue(
      new ResponseModel<Bug[]>("tx-1").withResponse([]),
    );
  });

  const localBug = (issueNumber: number, status: string) =>
    Bug.builder()
      .setTitle("Local")
      .setDescription("Local")
      .setStatus(status)
      .setGithubRepo("Repo1")
      .setGitIssueNumber(issueNumber)
      .build();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should sync bugs successfully from GitHub issues", async () => {
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("app-id");
    mockGithubConfig.getGitHubPrivateKey = vi
      .fn()
      .mockReturnValue("private-key");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue([
      "VariaMos/VariaMosAdmin",
    ]);

    mockTokenResolver.resolveGitHubToken.mockResolvedValue("mock-token");
    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 5,
        title: "Test Issue",
        body: "Test Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        user: { login: "user" },
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    const req = new RequestModel<void>("tx-1");
    const res = await useCase.syncBugs(req);

    expect(res.errorCode).toBeUndefined();
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "tx-1",
        data: expect.objectContaining({
          title: "Test Issue",
          description: "Test Body",
          githubRepo: "VariaMos/VariaMosAdmin",
          gitIssueNumber: 5,
        }),
      }),
      undefined,
    );
    expect(logger.info).toHaveBeenCalledWith(
      "Starting bugs sync for repos: VariaMos/VariaMosAdmin",
    );
    expect(logger.info).toHaveBeenCalledWith(
      "Synchronization finished: Created 1 and Updated 0 bugs.",
    );
  });

  it("shares a running synchronization rather than starting a second one", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("mock-token");
    let answerGitHub: (issues: []) => void = () => {};
    mockIssueTracker.getIssues.mockReturnValue(
      new Promise((resolve) => {
        answerGitHub = resolve;
      }),
    );

    const first = useCase.syncBugs(new RequestModel<void>("periodicSyncBugs"));
    const second = useCase.syncBugs(new RequestModel<void>("syncBugs"));
    await vi.waitFor(() =>
      expect(mockIssueTracker.getIssues).toHaveBeenCalledWith(
        "Repo1",
        "mock-token",
      ),
    );
    answerGitHub([]);

    expect(await second).toBe(await first);
    expect(mockIssueTracker.getIssues).toHaveBeenCalledOnce();

    mockIssueTracker.getIssues.mockResolvedValue([]);
    await useCase.syncBugs(new RequestModel<void>("syncBugs"));

    expect(mockIssueTracker.getIssues).toHaveBeenCalledTimes(2);
  });

  it("records a synchronization asked by an administrator, not the scheduled one", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("");

    await useCase.syncBugs(new RequestModel<void>("periodicSyncBugs"));
    expect(mockJournal.record).not.toHaveBeenCalled();

    await useCase.syncBugs(
      new RequestModel<void>("syncBugs", undefined, "admin-1"),
    );
    expect(mockJournal.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        actorId: "admin-1",
        action: "bug.sync",
        entityType: "bug",
        outcome: "failed",
        errorCode: DomainErrorCodes.INVALID_INPUT,
      }),
    );
  });

  it("should return error if github token/app configs are not defined", async () => {
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue(undefined);
    mockGithubConfig.getGitHubPrivateKey = vi.fn().mockReturnValue(undefined);
    mockGithubConfig.getGitHubToken.mockReturnValue("");

    const req = new RequestModel<void>("tx-1");
    const res = await useCase.syncBugs(req);

    expect(res.errorCode).toBe("INVALID_INPUT");
    expect(res.message).toBe("GitHub Sync is not configured.");
  });

  it("should fail validation if credentials contain only whitespace", async () => {
    // Test appId with whitespace only
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("   ");
    mockGithubConfig.getGitHubPrivateKey = vi
      .fn()
      .mockReturnValue("private-key");
    mockGithubConfig.getGitHubToken.mockReturnValue("");
    let res = await useCase.syncBugs(new RequestModel<void>("tx-1"));
    expect(res.errorCode).toBe("INVALID_INPUT");

    // Test privateKey with whitespace only
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("app-id");
    mockGithubConfig.getGitHubPrivateKey = vi.fn().mockReturnValue("   ");
    mockGithubConfig.getGitHubToken.mockReturnValue("");
    res = await useCase.syncBugs(new RequestModel<void>("tx-1"));
    expect(res.errorCode).toBe("INVALID_INPUT");

    // Test patToken with whitespace only
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("");
    mockGithubConfig.getGitHubPrivateKey = vi.fn().mockReturnValue("");
    mockGithubConfig.getGitHubToken.mockReturnValue("   ");
    res = await useCase.syncBugs(new RequestModel<void>("tx-1"));
    expect(res.errorCode).toBe("INVALID_INPUT");
  });

  it("should fail validation if only one of appId or privateKey is provided", async () => {
    // AppId provided, privateKey missing
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("app-id");
    mockGithubConfig.getGitHubPrivateKey = vi.fn().mockReturnValue("");
    mockGithubConfig.getGitHubToken.mockReturnValue("");
    let res = await useCase.syncBugs(new RequestModel<void>("tx-1"));
    expect(res.errorCode).toBe("INVALID_INPUT");

    // PrivateKey provided, appId missing
    mockGithubConfig.getGitHubAppId = vi.fn().mockReturnValue("");
    mockGithubConfig.getGitHubPrivateKey = vi
      .fn()
      .mockReturnValue("private-key");
    mockGithubConfig.getGitHubToken.mockReturnValue("");
    res = await useCase.syncBugs(new RequestModel<void>("tx-1"));
    expect(res.errorCode).toBe("INVALID_INPUT");
  });

  it("should skip repo if token could not be resolved", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1", "Repo2"]);
    mockTokenResolver.resolveGitHubToken
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("token2");

    mockIssueTracker.getIssues.mockResolvedValue([]);
    mockBugRepository.queryBugs.mockResolvedValue(
      new ResponseModel<Bug[]>("tx-1").withResponse([]),
    );

    const req = new RequestModel<void>("tx-1");
    const res = await useCase.syncBugs(req);

    expect(mockTokenResolver.resolveGitHubToken).toHaveBeenCalledTimes(2);
    expect(mockIssueTracker.getIssues).toHaveBeenCalledTimes(1); // called only for Repo2
    expect(logger.warn).toHaveBeenCalledWith(
      "GitHub token could not be resolved for repo: Repo1. Skipping.",
    );
    // ADM-N52: Repo2 is saved, and the pass fails for its task to alert
    expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect(res.message).toBe("GitHub synchronization incomplete for Repo1");
  });

  it("fails the pass when an issue cannot be saved, past the other issues", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.getIssues.mockResolvedValue([
      { number: 1, title: "One", state: "open", created_at: "2026-07-13" },
      { number: 2, title: "Two", state: "open", created_at: "2026-07-13" },
    ]);
    mockBugRepository.queryBugs.mockResolvedValue(
      new ResponseModel<Bug[]>("tx-1").withResponse([]),
    );
    mockBugRepository.saveOrUpdateBug
      .mockResolvedValueOnce(
        new ResponseModel<{ created: boolean; updated: boolean }>(
          "tx-1",
        ).withError(DomainErrorCodes.SYSTEM_ERROR, "db down"),
      )
      .mockResolvedValueOnce(
        new ResponseModel<{ created: boolean; updated: boolean }>(
          "tx-1",
        ).withResponse({ created: true, updated: false }),
      );

    const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith("1 issue(s) of Repo1 not saved");
    expect(res.message).toBe("GitHub synchronization incomplete for Repo1");
  });

  it("should skip issues that are pull requests", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Normal Issue",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        pull_request: undefined,
      },
      {
        number: 2,
        title: "Pull Request",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        pull_request: {},
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledTimes(1);
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          gitIssueNumber: 1,
        }),
      }),
      undefined,
    );
  });

  it("should handle issues with no labels or non-array labels gracefully", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "No labels",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        labels: undefined,
      },
      {
        number: 2,
        title: "Non-array labels",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        // Pass a truthy object that is not an array to kill the && -> || mutant on line 57
        labels: {} as GitHubIssueLabel[],
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(res.errorCode).toBeUndefined();
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledTimes(2);
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          priority: "medium",
        }),
      }),
      undefined,
    );
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          priority: "medium",
        }),
      }),
      undefined,
    );
  });

  it("should map the critical, high and low priority labels correctly", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    const labelsToTest = [
      {
        labels: [{ name: "high" }, { name: "other-label" }],
        expectedPriority: "high",
      },
      {
        labels: [{ name: "p1" }, { name: "other-label" }],
        expectedPriority: "high",
      },
      {
        labels: [{ name: "critical" }, { name: "other-label" }],
        expectedPriority: "critical",
      },
      {
        labels: [{ name: "P0" }, { name: "other-label" }],
        expectedPriority: "critical",
      },
      {
        labels: [{ name: "blocker" }, { name: "other-label" }],
        expectedPriority: "critical",
      },
      {
        // The label the module writes wins over a second, lower one
        labels: [{ name: "high" }, { name: "critical" }],
        expectedPriority: "critical",
      },
      {
        labels: [{ name: "urg" }, { name: "other-label" }],
        expectedPriority: "high",
      },
      {
        labels: [{ name: "important" }, { name: "other-label" }],
        expectedPriority: "high",
      },
      {
        labels: [{ name: "low" }, { name: "other-label" }],
        expectedPriority: "low",
      },
      {
        labels: [{ name: "p3" }, { name: "other-label" }],
        expectedPriority: "low",
      },
      {
        labels: [{ name: "minor" }, { name: "other-label" }],
        expectedPriority: "low",
      },
      {
        labels: [{ name: "unknown-label" }, { name: "other-label" }],
        expectedPriority: "medium",
      },
      // Whole words only (EV-145, MET-15)
      ...["workflow", "follow-up", "slow", "highlight", "p10", "blockers"].map(
        (name) => ({ labels: [{ name }], expectedPriority: "medium" }),
      ),
      { labels: [{ name: "priority: high" }], expectedPriority: "high" },
      { labels: [{ name: "priority/low" }], expectedPriority: "low" },
      { labels: [{ name: "Urgent" }], expectedPriority: "high" },
    ];

    mockIssueTracker.getIssues.mockResolvedValue(
      labelsToTest.map((item, index) => ({
        number: index + 1,
        title: `Bug ${index}`,
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        labels: item.labels,
      })),
    );

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledTimes(
      labelsToTest.length,
    );
    labelsToTest.forEach((item, index) => {
      expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          data: expect.objectContaining({
            priority: item.expectedPriority,
          }),
        }),
        undefined,
      );
    });
  });

  it("should map high/low priority labels and category correctly with multiple labels and case insensitivity", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 10,
        title: "High Bug with multiple labels",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        // 'important' is high priority. 'eDiToR' (mixed case) should map to 'Editor'
        // We include 'other-label' to kill some -> every mutant (since length > 1)
        labels: [
          { name: "important" },
          { name: "eDiToR" },
          { name: "other-label" },
        ],
      },
      {
        number: 11,
        title: "Low Bug with multiple labels",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        // 'minor' is low priority. We include 'other-label' to kill some -> every
        labels: [{ name: "minor" }, { name: "other-label" }],
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    const req = new RequestModel<void>("tx-1");
    await useCase.syncBugs(req);

    // Verify first bug has high priority and Editor category
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          priority: "high",
          category: "Editor",
        }),
      }),
      undefined,
    );

    // Verify second bug has low priority and undefined category
    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          priority: "low",
          category: undefined,
        }),
      }),
      undefined,
    );
  });

  it("keeps the finer local statuses and follows a close or a reopen on GitHub", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockBugRepository.queryBugs.mockResolvedValue(
      new ResponseModel<Bug[]>("tx-1").withResponse([
        localBug(1, "in_progress"),
        localBug(2, "resolved"),
        localBug(3, "in_progress"),
        localBug(4, "closed"),
      ]),
    );
    const issue = (number: number, state: string) => ({
      number,
      title: "Issue",
      body: "Body",
      state,
      created_at: "2026-07-13T00:00:00Z",
    });
    mockIssueTracker.getIssues.mockResolvedValue([
      issue(1, "open"),
      issue(2, "closed"),
      issue(3, "closed"),
      issue(4, "open"),
    ]);
    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({ created: false, updated: true }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    const saved = mockBugRepository.saveOrUpdateBug.mock.calls.map(
      ([request]) => request.data?.status,
    );
    expect(saved).toEqual(["in_progress", "resolved", "closed", "open"]);
    // EV-145, MET-12: each status names the one it was computed from, so
    // that a status changed meanwhile is kept
    const readAs = mockBugRepository.saveOrUpdateBug.mock.calls.map(
      ([, statusReadAs]) => statusReadAs,
    );
    expect(readAs).toEqual([
      "in_progress",
      "resolved",
      "in_progress",
      "closed",
    ]);
  });

  it("skips a repository whose local bugs cannot be read", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");
    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Issue",
        body: "Body",
        state: "closed",
        created_at: "2026-07-13T00:00:00Z",
      },
    ]);
    mockBugRepository.queryBugs.mockResolvedValue(
      new ResponseModel<Bug[]>("tx-1").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Failed",
      ),
    );

    const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).not.toHaveBeenCalled();
    expect(res.message).toBe("GitHub synchronization incomplete for Repo1");
  });

  it("should map issue state to open or closed status correctly", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Closed Bug",
        body: "Body",
        state: "closed",
        created_at: "2026-07-13T00:00:00Z",
      },
      {
        number: 2,
        title: "Open Bug",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          status: "closed",
        }),
      }),
      undefined,
    );

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          status: "open",
        }),
      }),
      undefined,
    );
  });

  it("should set creator to Github login or default to System", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Bug with user",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        user: { login: "github-user" },
      },
      {
        number: 2,
        title: "Bug without user",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        user: undefined,
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          githubCreator: "github-user",
        }),
      }),
      undefined,
    );

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          githubCreator: "System",
        }),
      }),
      undefined,
    );
  });

  it("should set assignee login or undefined", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Bug with assignee",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        assignee: { login: "assignee-user" },
      },
      {
        number: 2,
        title: "Bug without assignee",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        assignee: undefined,
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          githubAssignee: "assignee-user",
        }),
      }),
      undefined,
    );

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          githubAssignee: undefined,
        }),
      }),
      undefined,
    );
  });

  it("should fall back to created_at or empty string for updatedAt", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Bug with updated_at",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        updated_at: "2026-07-14T00:00:00Z",
      },
      {
        number: 2,
        title: "Bug without updated_at",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
        updated_at: undefined,
      },
      {
        number: 3,
        title: "Bug without dates",
        body: "Body",
        state: "open",
        created_at: undefined,
        updated_at: undefined,
      },
    ]);

    mockBugRepository.saveOrUpdateBug.mockResolvedValue(
      new ResponseModel<{ created: boolean; updated: boolean }>(
        "tx-1",
      ).withResponse({
        created: true,
        updated: false,
      }),
    );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(logger.err).not.toHaveBeenCalled();

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          updatedAt: new Date("2026-07-14T00:00:00Z"),
        }),
      }),
      undefined,
    );

    expect(mockBugRepository.saveOrUpdateBug).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          updatedAt: new Date("2026-07-13T00:00:00Z"),
        }),
      }),
      undefined,
    );

    const calls = mockBugRepository.saveOrUpdateBug.mock.calls;
    expect(calls.length).toBe(3);
    const thirdCall = calls[2];
    if (!thirdCall?.[0]?.data) {
      throw new Error("Expected third call to have data");
    }
    const updatedAt = thirdCall[0].data.updatedAt;
    expect(updatedAt).toBeInstanceOf(Date);
    expect(Number.isNaN(updatedAt.getTime())).toBe(true);
  });

  it("should accurately count created and updated bugs in the summary log", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["Repo1"]);
    mockTokenResolver.resolveGitHubToken.mockResolvedValue("token");

    mockIssueTracker.getIssues.mockResolvedValue([
      {
        number: 1,
        title: "Bug 1",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
      },
      {
        number: 2,
        title: "Bug 2",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
      },
      {
        number: 3,
        title: "Bug 3",
        body: "Body",
        state: "open",
        created_at: "2026-07-13T00:00:00Z",
      },
    ]);

    mockBugRepository.saveOrUpdateBug
      .mockResolvedValueOnce(
        new ResponseModel<{ created: boolean; updated: boolean }>(
          "tx-1",
        ).withResponse({
          created: true,
          updated: false,
        }),
      )
      .mockResolvedValueOnce(
        new ResponseModel<{ created: boolean; updated: boolean }>(
          "tx-1",
        ).withResponse({
          created: false,
          updated: true,
        }),
      )
      .mockResolvedValueOnce(
        new ResponseModel<{ created: boolean; updated: boolean }>("tx-1"),
      );

    await useCase.syncBugs(new RequestModel<void>("tx-1"));

    expect(logger.info).toHaveBeenCalledWith(
      "Synchronization finished: Created 1 and Updated 1 bugs.",
    );
  });

  it("should return SYSTEM_ERROR if synchronization throws an exception", async () => {
    mockGithubConfig.getGitHubToken.mockReturnValue("pat-token");
    mockGithubConfig.getGitHubManagedRepos.mockImplementation(() => {
      throw new Error("Disk read error");
    });

    const req = new RequestModel<void>("tx-1");
    const res = await useCase.syncBugs(req);

    expect(res.errorCode).toBe("SYSTEM_ERROR");
    expect(res.message).toBe(INTERNAL_ERROR_MESSAGE);
  });

  /**
   * EV-145, MET-01: an issue the bug cannot hold stopped the whole
   * synchronization, at every pass; the audit replayed it with three issues
   * in o/a, the second one blank, and one issue in o/b.
   */
  describe("an issue the bug cannot hold", () => {
    const issue = (number: number, body: string | null, title = "Crash") => ({
      number,
      title,
      body,
      state: "open",
      created_at: "2026-11-29T00:00:00Z",
      user: { login: "someone" },
    });
    const savedIssues = () =>
      mockBugRepository.saveOrUpdateBug.mock.calls.map(
        ([request]) =>
          `${request.data?.githubRepo}#${request.data?.gitIssueNumber}`,
      );

    beforeEach(() => {
      mockGithubConfig.getGitHubToken.mockReturnValue("pat");
      mockGithubConfig.getGitHubManagedRepos.mockReturnValue(["o/a", "o/b"]);
      mockTokenResolver.resolveGitHubToken.mockResolvedValue("mock-token");
      mockBugRepository.saveOrUpdateBug.mockResolvedValue(
        new ResponseModel<{ created: boolean; updated: boolean }>(
          "tx-1",
        ).withResponse({ created: true, updated: false }),
      );
    });

    it("saves an issue with a blank body, and the issues after it", async () => {
      mockIssueTracker.getIssues.mockImplementation(async (repo) =>
        repo === "o/a"
          ? [issue(1, "First"), issue(2, "  \n "), issue(3, "Third")]
          : [issue(4, "Fourth")],
      );

      const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

      expect(res.errorCode).toBeUndefined();
      expect(savedIssues()).toEqual(["o/a#1", "o/a#2", "o/a#3", "o/b#4"]);
      expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gitIssueNumber: 2,
            description: "No description provided.",
          }),
        }),
        undefined,
      );
    });

    it("saves an issue with a blank title under its number", async () => {
      mockIssueTracker.getIssues.mockImplementation(async (repo) =>
        repo === "o/a" ? [issue(2, "Body", " ")] : [],
      );

      const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

      expect(res.errorCode).toBeUndefined();
      expect(mockBugRepository.saveOrUpdateBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ title: "Issue #2" }),
        }),
        undefined,
      );
    });

    it("counts and skips any other issue it cannot read", async () => {
      const malformed = {
        ...issue(2, "Body"),
        // A label without a name, as no GitHub answer should give
        labels: [{} as GitHubIssueLabel],
      };
      mockIssueTracker.getIssues.mockImplementation(async (repo) =>
        repo === "o/a"
          ? [issue(1, "First"), malformed, issue(3, "Third")]
          : [issue(4, "Fourth")],
      );

      const res = await useCase.syncBugs(new RequestModel<void>("tx-1"));

      expect(savedIssues()).toEqual(["o/a#1", "o/a#3", "o/b#4"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Issue o\/a#2 not saved: /),
      );
      // The pass fails, so that the background task alerts (ADM-N52)
      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(res.message).toBe("GitHub synchronization incomplete for o/a");
    });
  });
});
