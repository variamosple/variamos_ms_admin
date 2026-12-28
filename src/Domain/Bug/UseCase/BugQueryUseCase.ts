import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { BugFilter } from "#src/Domain/Bug/Entity/BugFilter.js";
import type { BugNote } from "#src/Domain/Bug/Entity/BugNote.js";
import type { BugStatusLog } from "#src/Domain/Bug/Entity/BugStatusLog.js";
import type { BugRepositories } from "#src/Domain/Bug/Repository/BugRepositories.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { safeErrorSummary } from "#src/Domain/Core/Error/errorMessage.js";
import { INTERNAL_ERROR_MESSAGE } from "#src/Domain/Core/Error/InternalErrorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";

export const ALLOWED_CATEGORIES = [
  "Editor",
  "Model",
  "Language",
  "Project",
  "Simulation",
  "Account/Security",
  "Other",
];

export class BugQueryUseCase {
  public constructor(
    private readonly repositories: Pick<BugRepositories, "queries" | "notes">,
    private readonly githubConfig: IBugTrackerConfig,
    private readonly logger: ILogger,
  ) {}

  public async queryBugs(
    request: RequestModel<BugFilter>,
  ): Promise<ResponseModel<Bug[]>> {
    const given = request.data || new BugFilter();
    const filter = given.repo
      ? given
      : given.withManagedRepos(this.githubConfig.getGitHubManagedRepos());
    return await this.repositories.queries.queryBugs(
      new RequestModel(request.transactionId, filter),
    );
  }

  public async queryLocalBugs(
    request: RequestModel<BugFilter>,
  ): Promise<ResponseModel<Bug[]>> {
    return await this.repositories.queries.queryLocalBugs(request);
  }

  public async queryHistory(
    request: RequestModel<string>,
  ): Promise<ResponseModel<BugStatusLog[]>> {
    return await this.repositories.queries.queryHistory(request);
  }

  public queryBugRepos(
    request: RequestModel<void>,
  ): Promise<ResponseModel<string[]>> {
    const response = new ResponseModel<string[]>(request.transactionId);
    try {
      response.data = [...this.githubConfig.getGitHubManagedRepos()];
    } catch (error) {
      this.logger.err(
        `BugQueryUseCase.queryBugRepos: ${safeErrorSummary(error)}`,
      );
      response.withError(DomainErrorCodes.SYSTEM_ERROR, INTERNAL_ERROR_MESSAGE);
    }
    return Promise.resolve(response);
  }

  public queryCategories(
    request: RequestModel<void>,
  ): Promise<ResponseModel<string[]>> {
    const response = new ResponseModel<string[]>(request.transactionId);
    response.data = ALLOWED_CATEGORIES;
    return Promise.resolve(response);
  }

  public async queryNotes(
    request: RequestModel<string>,
  ): Promise<ResponseModel<BugNote[]>> {
    return await this.repositories.notes.queryNotes(request);
  }
}
