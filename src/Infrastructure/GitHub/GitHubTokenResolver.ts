import crypto from "node:crypto";
import type { AxiosInstance } from "axios";
import logger from "#src/common/logger.js";
import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import type { IGitHubTokenProvider } from "#src/Domain/Bug/Service/IGitHubTokenProvider.js";
import { httpFailureMessage } from "#src/Infrastructure/Http/httpFailure.js";
import { createGitHubHttp } from "./githubHttp.js";
import { formatGitHubPrivateKey } from "./githubPrivateKey.js";

export class GitHubTokenResolver implements IGitHubTokenProvider {
  public readonly tokenCache = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  public constructor(
    private readonly githubConfig: IBugTrackerConfig,
    private readonly http: Pick<
      AxiosInstance,
      "get" | "post"
    > = createGitHubHttp(),
  ) {}

  /**
   * An installation token of the GitHub App for this repository, or "" when
   * the App is not configured or fails: the publication is then refused,
   * never made with a personal token (ADR-0141).
   */
  public async resolveGitHubToken(repo: string): Promise<string> {
    const appId = this.githubConfig.getGitHubAppId().trim();
    const privateKey = this.githubConfig.getGitHubPrivateKey().trim();
    if (!appId || !privateKey) return "";

    try {
      const cached = this.tokenCache.get(repo);
      if (cached && cached.expiresAt > Date.now() + 120000) {
        return cached.token;
      }

      const jwt = this.generateAppJwt(appId, privateKey);

      const installUrl = `https://api.github.com/repos/${repo}/installation`;
      const installResponse = await this.http.get<{ id: number }>(installUrl, {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "VariaMos-MS-Admin",
        },
      });
      const installationId = installResponse.data.id;

      const tokenUrl = `https://api.github.com/app/installations/${installationId}/access_tokens`;
      const tokenResponse = await this.http.post<{
        token: string;
        expires_at: string;
      }>(
        tokenUrl,
        {},
        {
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "VariaMos-MS-Admin",
          },
        },
      );

      const token = tokenResponse.data.token;
      const expiresAt = new Date(tokenResponse.data.expires_at).getTime();

      this.tokenCache.set(repo, { token, expiresAt });
      return token;
    } catch (error) {
      logger.err(
        `Failed to resolve GitHub App token for ${repo}: ${httpFailureMessage(error)}`,
      );
      return "";
    }
  }

  private generateAppJwt(appId: string, privateKey: string): string {
    // cspell:disable-next-line
    const header = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"; // base64url for {"alg":"RS256","typ":"JWT"}
    const now = Math.floor(Date.now() / 1000) - 60; // 1 min clock skew
    const payload = Buffer.from(
      JSON.stringify({
        iat: now,
        exp: now + 600, // 10 minutes
        iss: appId,
      }),
    ).toString("base64url");

    const sign = crypto.createSign("RSA-SHA256");
    sign.update(`${header}.${payload}`);
    const signature = sign.sign(
      formatGitHubPrivateKey(privateKey),
      "base64url",
    );

    return `${header}.${payload}.${signature}`;
  }
}
