import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The file that holds the private key of the GitHub App, its only source
 * since the switch of 2026-12-15 (EV-14, ADR-0146).
 */
export const GITHUB_PRIVATE_KEY_PATH = "GITHUB_PRIVATE_KEY_PATH";

/**
 * The private key of the GitHub App, trimmed: a key copied on one line may
 * hold its line breaks escaped (`\n`).
 */
export function formatGitHubPrivateKey(privateKey: string): string {
  return privateKey.trim().replace(/\\n/g, "\n");
}

/** True when the key can sign the tokens of the GitHub App. */
function isReadableGitHubPrivateKey(privateKey: string): boolean {
  try {
    createPrivateKey(formatGitHubPrivateKey(privateKey));
    return true;
  } catch {
    return false;
  }
}

export interface GitHubPrivateKeySource {
  /** The key to sign with, "" when none is set or the one set is unusable. */
  readonly key: string;
  /**
   * Why the key set cannot be used. It names the variable, the rule and at
   * most an error code: never the key, its length nor the path of its file.
   */
  readonly problem?: string;
}

const CANNOT_SIGN = "the GitHub App cannot sign in";

const errorCode = (error: unknown): string =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "unknown error";

/** The key read from its file, or why it cannot be used. */
function keyFromFile(keyPath: string): GitHubPrivateKeySource {
  let content: string;
  try {
    content = readFileSync(path.resolve(process.cwd(), keyPath), "utf8");
  } catch (error) {
    const code = errorCode(error);
    const rule =
      code === "ENOENT" ? "names no file" : `cannot be read (${code})`;
    return {
      key: "",
      problem: `${GITHUB_PRIVATE_KEY_PATH} ${rule}: ${CANNOT_SIGN}`,
    };
  }
  return isReadableGitHubPrivateKey(content)
    ? { key: content }
    : {
        key: "",
        problem: `${GITHUB_PRIVATE_KEY_PATH} does not hold a readable private key: ${CANNOT_SIGN}`,
      };
}

/**
 * The private key of the GitHub App, read once when the server starts from
 * the file of GITHUB_PRIVATE_KEY_PATH (decision of 2026-11-02, approach A).
 */
export function loadGitHubPrivateKey(
  env: NodeJS.ProcessEnv,
): GitHubPrivateKeySource {
  const keyPath = env[GITHUB_PRIVATE_KEY_PATH]?.trim() ?? "";
  return keyPath ? keyFromFile(keyPath) : { key: "" };
}
