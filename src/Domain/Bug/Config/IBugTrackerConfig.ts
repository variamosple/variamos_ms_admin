/** The GitHub settings of the bug tracker: the GitHub App only (ADR-0141). */
export interface IBugTrackerConfig {
  getGitHubManagedRepos(): string[];
  getGitHubAppId(): string;
  getGitHubPrivateKey(): string;
}
