import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import {
  isManagedRepository,
  UNMANAGED_REPOSITORY_MESSAGE,
} from "#src/Domain/Bug/Config/ManagedRepository.js";
import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import {
  IN_PROGRESS_LABEL,
  isBugStatus,
  isIssueOpen,
} from "#src/Domain/Bug/Entity/BugStatus.js";
import {
  GITHUB_APP_UNAVAILABLE_MESSAGE,
  type IGitHubTokenProvider,
} from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import type { IIssueTrackerService } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import { approvedIssueOf } from "./bugApproval.js";

/** The issue an approved bug opened on GitHub. */
export interface PublishedIssue {
  gitIssueNumber: number;
  githubHtmlUrl: string;
}

/** How to undo the GitHub side of a change whose write failed. */
export interface Undoing {
  run?: () => Promise<void>;
}

/** What the issue side of a bug needs: the managed repositories and their tokens. */
export interface BugIssueSyncDependencies {
  githubConfig: IBugTrackerConfig;
  tokenResolver: IGitHubTokenProvider;
  issueTrackerService: IIssueTrackerService;
}

/** The GitHub issue of a bug: opened on approval, then kept in step with its status. */
export class BugIssueSync {
  private readonly githubConfig: IBugTrackerConfig;
  private readonly tokenResolver: IGitHubTokenProvider;
  private readonly issueTrackerService: IIssueTrackerService;

  public constructor(dependencies: BugIssueSyncDependencies) {
    this.githubConfig = dependencies.githubConfig;
    this.tokenResolver = dependencies.tokenResolver;
    this.issueTrackerService = dependencies.issueTrackerService;
  }

  /** Opens the issue of an approved bug; a string tells why it failed. */
  public async publishApproved(
    bug: Bug,
    repo: string,
    comment: string | undefined,
  ): Promise<PublishedIssue | string> {
    if (!isManagedRepository(this.githubConfig, repo)) {
      return UNMANAGED_REPOSITORY_MESSAGE;
    }
    const gitHubToken = await this.tokenResolver.resolveGitHubToken(repo);
    if (!gitHubToken) return GITHUB_APP_UNAVAILABLE_MESSAGE;
    const issueNum = await this.issueTrackerService.createIssue(
      repo,
      approvedIssueOf(bug, comment),
      gitHubToken,
    );
    if (!issueNum) {
      return "Failed to push bug to GitHub repository. Please verify repository existence and permissions.";
    }
    return {
      gitIssueNumber: issueNum,
      githubHtmlUrl: `https://github.com/${repo}/issues/${issueNum}`,
    };
  }

  /**
   * Closes an issue that no bug records (EV-145, FEA-22): the write that
   * followed its creation failed. A failure is logged, with its number.
   */
  public async closeUnrecorded(
    repo: string,
    issueNumber: number,
  ): Promise<void> {
    const token = await this.tokenResolver.resolveGitHubToken(repo);
    const closed =
      token !== "" &&
      (await this.issueTrackerService.closeIssue(repo, issueNumber, token));
    if (!closed) {
      throw new Error(`issue ${repo}#${issueNumber} left open`);
    }
  }

  /**
   * Closes, reopens and labels the issue as the status moves; false on
   * failure. From a status outside the list, the state of the issue is not
   * known: it is set to the one of the new status, closed or reopened.
   */
  public async applyStatusOnGitHub(
    repo: string,
    issueNumber: number,
    from: string,
    to: string,
  ): Promise<boolean> {
    const token = await this.tokenResolver.resolveGitHubToken(repo);
    if (!token) return false;

    const knownFrom = isBugStatus(from);
    const willBeOpen = isIssueOpen(to);
    const wasOpen = knownFrom ? isIssueOpen(from) : !willBeOpen;
    if (wasOpen && !willBeOpen) {
      if (
        !(await this.issueTrackerService.closeIssue(repo, issueNumber, token))
      )
        return false;
    } else if (
      !wasOpen &&
      willBeOpen &&
      !(await this.issueTrackerService.reopenIssue(repo, issueNumber, token))
    ) {
      return false;
    }

    // The label only refines an open issue: a failure is logged by the
    // service and does not block the status
    if (to === "in_progress") {
      await this.issueTrackerService.addLabels(
        repo,
        issueNumber,
        [IN_PROGRESS_LABEL],
        token,
      );
    } else if (from === "in_progress" || !knownFrom) {
      await this.issueTrackerService.removeLabel(
        repo,
        issueNumber,
        IN_PROGRESS_LABEL,
        token,
      );
    }
    return true;
  }

  /**
   * Opens the issue of an approved bug, or moves its issue along the status;
   * a string tells why GitHub refused. `undoing` receives the way back.
   * A bug leaving a status outside the list never opens an issue (that is
   * the approval of a pending bug), and its issue has no known way back.
   */
  public async changeFor(
    bug: Bug,
    change: { from: string; to: string; comment: string | undefined },
    undoing: Undoing,
  ): Promise<PublishedIssue | string | undefined> {
    const { from: previousStatus, to: status, comment } = change;
    const { githubRepo, gitIssueNumber } = bug;
    if (!githubRepo) return undefined;
    const knownFrom = isBugStatus(previousStatus);

    if (status === "open" && !gitIssueNumber && knownFrom) {
      const published = await this.publishApproved(bug, githubRepo, comment);
      if (typeof published !== "string") {
        undoing.run = () =>
          this.closeUnrecorded(githubRepo, published.gitIssueNumber);
      }
      return published;
    }

    // The issue follows the status before the database does: when GitHub
    // refuses, nothing changes, and a synchronization cannot undo the status
    if (gitIssueNumber) {
      const synced = await this.applyStatusOnGitHub(
        githubRepo,
        gitIssueNumber,
        previousStatus,
        status,
      );
      if (!synced) {
        return "The GitHub issue could not be updated; the status was not changed.";
      }
      if (!knownFrom) return undefined;
      undoing.run = async () => {
        await this.applyStatusOnGitHub(
          githubRepo,
          gitIssueNumber,
          status,
          previousStatus,
        );
      };
    }
    return undefined;
  }
}
