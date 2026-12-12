/** Why a publication is refused when the GitHub App gives no token. */
export const GITHUB_APP_UNAVAILABLE_MESSAGE =
  "The GitHub App is not configured or could not sign in.";

/**
 * Gives the token to call GitHub for a repository: an installation token of
 * the GitHub App, or "" when the App is not configured or fails. No personal
 * token stands in (ADR-0141). Implemented in Infrastructure, where the HTTP
 * client lives (T-18 lot 3a).
 */
export interface IGitHubTokenProvider {
  resolveGitHubToken(repo: string): Promise<string>;
}
