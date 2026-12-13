import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/** The file that holds the private key of the GitHub App (EV-14). */
export const GITHUB_PRIVATE_KEY_PATH = "GITHUB_PRIVATE_KEY_PATH";
/** The key itself, in the environment: the fallback while the file is set up. */
export const GITHUB_PRIVATE_KEY = "GITHUB_PRIVATE_KEY";

/**
 * The private key of the GitHub App as the environment holds it: the line
 * breaks may come escaped (`\n`) from a one-line variable.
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
  /** Both variables are set: the file is used, the variable is ignored. */
  readonly bothSet: boolean;
}

const CANNOT_SIGN = "the GitHub App cannot sign in";

const errorCode = (error: unknown): string =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "unknown error";

/** The key read from its file, or why it cannot be used. */
function keyFromFile(
  keyPath: string,
  bothSet: boolean,
): GitHubPrivateKeySource {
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
      bothSet,
    };
  }
  return isReadableGitHubPrivateKey(content)
    ? { key: content, bothSet }
    : {
        key: "",
        problem: `${GITHUB_PRIVATE_KEY_PATH} does not hold a readable private key: ${CANNOT_SIGN}`,
        bothSet,
      };
}

/**
 * The private key of the GitHub App, read once when the server starts:
 * from the file of GITHUB_PRIVATE_KEY_PATH, which wins when both are set,
 * otherwise from GITHUB_PRIVATE_KEY (decision of 2026-11-02, approach A).
 */
export function loadGitHubPrivateKey(
  env: NodeJS.ProcessEnv,
): GitHubPrivateKeySource {
  const keyPath = env[GITHUB_PRIVATE_KEY_PATH]?.trim() ?? "";
  const value = env[GITHUB_PRIVATE_KEY]?.trim() ?? "";
  if (keyPath) return keyFromFile(keyPath, value !== "");
  if (!value) return { key: "", bothSet: false };
  return isReadableGitHubPrivateKey(value)
    ? { key: value, bothSet: false }
    : {
        key: "",
        problem: `${GITHUB_PRIVATE_KEY} is not a readable private key: ${CANNOT_SIGN}`,
        bothSet: false,
      };
}
