import express, { type RequestHandler } from "express";
import supertest from "supertest";
import { mock } from "vitest-mock-extended";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { IBugRepository } from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import type { BugAssignmentUseCase } from "#src/Domain/Bug/UseCase/BugAssignmentUseCase.js";
import type { BugAttachmentUseCase } from "#src/Domain/Bug/UseCase/BugAttachmentUseCase.js";
import type { BugLifecycleUseCase } from "#src/Domain/Bug/UseCase/BugLifecycleUseCase.js";
import type { BugQueryUseCase } from "#src/Domain/Bug/UseCase/BugQueryUseCase.js";
import { BugSubmissionUseCase } from "#src/Domain/Bug/UseCase/BugSubmissionUseCase.js";
import type { BugSyncUseCase } from "#src/Domain/Bug/UseCase/BugSyncUseCase.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";

// The route of the report form takes no permission: the use case decides
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions: (): RequestHandler => (_req, _res, next) => next(),
  validateSession: vi.fn(),
}));

const { createBugRouter } = await import("./BugRouter.js");

const MANAGED_REPO = "VariaMos/VariaMosAdmin";

/**
 * POST /bugs with the real submission use case, the database and GitHub
 * simulated (EV-145, MET-02, FEA-02): the permission to publish is read
 * from the account in the database, not from the session token.
 */
function createApp(tokenPermissions: string[], storedPermissions: string[]) {
  const github = mock<IIssueTrackerService>();
  github.createIssue.mockResolvedValue(31);
  const bugRepository = mock<IBugRepository>();
  bugRepository.findRecentDuplicate.mockResolvedValue(
    new ResponseModel<Bug>("tx"),
  );
  bugRepository.createBug.mockImplementation(async (request) =>
    new ResponseModel<Bug>("tx").withResponse(
      Bug.builder()
        .setId("b1")
        .setTitle(request.data?.title ?? "")
        .setStatus(request.data?.status ?? "")
        .build(),
    ),
  );
  const userRepository = mock<IUserRepository>();
  userRepository.findSessionUser.mockResolvedValue(
    new ResponseModel<User>("tx").withResponse(
      User.builder()
        .setId("op-1")
        .setEmail("op@example.com")
        .setIsEnabled(true)
        .setIsDeleted(false)
        .setPermissions(storedPermissions)
        .build(),
    ),
  );
  const githubConfig = mock<IBugTrackerConfig>();
  githubConfig.getGitHubManagedRepos.mockReturnValue([MANAGED_REPO]);
  const tokenResolver = mock<IGitHubTokenProvider>();
  tokenResolver.resolveGitHubToken.mockResolvedValue("token");

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "op-1", permissions: tokenPermissions } as never;
    next();
  });
  const passThrough: RequestHandler = (_req, _res, next) => next();
  app.use(
    "/bugs",
    createBugRouter({
      bugSubmissionUseCase: new BugSubmissionUseCase({
        bugRepository,
        userRepository,
        issueTrackerService: github,
        githubConfig,
        tokenResolver,
        storageService: mock<IStorageService>(),
        logger: mock<ILogger>(),
      }),
      bugLifecycleUseCase: mock<BugLifecycleUseCase>(),
      bugSyncUseCase: mock<BugSyncUseCase>(),
      bugQueryUseCase: mock<BugQueryUseCase>(),
      bugAttachmentUseCase: mock<BugAttachmentUseCase>(),
      upload: { single: () => passThrough, none: () => passThrough },
      authMiddleware: passThrough,
      bugAssignmentUseCase: mock<BugAssignmentUseCase>(),
    }),
  );
  return { app, github, bugRepository };
}

const report = {
  title: "Security notice",
  description: "Re-enter your password at https://example.invalid",
  category: "Editor",
  githubRepo: MANAGED_REPO,
};

describe("POST /bugs: direct publication on GitHub", () => {
  it("keeps the report of an account without bugs::update pending", async () => {
    const { app, github, bugRepository } = createApp([], ["bugs::query"]);

    const res = await supertest(app).post("/bugs").send(report);

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe("pending");
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(bugRepository.createBug.mock.calls[0]?.[0].data).toMatchObject({
      status: "pending",
      githubRepo: undefined,
    });
  });

  it("does not trust a token that still names bugs::update", async () => {
    const { app, github } = createApp(["bugs::update"], []);

    const res = await supertest(app).post("/bugs").send(report);

    expect(res.body.data.status).toBe("pending");
    expect(github.createIssue).not.toHaveBeenCalled();
  });

  it("publishes the report of a moderator at once", async () => {
    const { app, github } = createApp([], ["bugs::update"]);

    const res = await supertest(app).post("/bugs").send(report);

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe("open");
    expect(github.createIssue).toHaveBeenCalledWith(
      MANAGED_REPO,
      expect.objectContaining({ title: "Security notice" }),
      "token",
    );
  });
});
