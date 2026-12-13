import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  formatGitHubPrivateKey,
  loadGitHubPrivateKey,
} from "./githubPrivateKey.js";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY = pair.privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();
const PUBLIC_KEY = pair.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();

let dir = "";
const file = (name: string): string => path.join(dir, name);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "github-key-"));
  writeFileSync(file("app.pem"), PRIVATE_KEY, { mode: 0o600 });
  writeFileSync(file("public.pem"), PUBLIC_KEY, { mode: 0o600 });
  writeFileSync(file("text.pem"), "not a key\n", { mode: 0o600 });
  writeFileSync(file("locked.pem"), PRIVATE_KEY, { mode: 0o600 });
  chmodSync(file("locked.pem"), 0o000);
  mkdirSync(file("folder.pem"));
});

afterAll(() => {
  chmodSync(file("locked.pem"), 0o600);
  rmSync(dir, { recursive: true, force: true });
});

const fromPath = (keyPath: string) =>
  loadGitHubPrivateKey({ GITHUB_PRIVATE_KEY_PATH: keyPath });

describe("loadGitHubPrivateKey", () => {
  it("has no key and no problem when neither variable is set", () => {
    expect(loadGitHubPrivateKey({})).toEqual({ key: "", bothSet: false });
    expect(
      loadGitHubPrivateKey({
        GITHUB_PRIVATE_KEY_PATH: "  ",
        GITHUB_PRIVATE_KEY: "",
      }),
    ).toEqual({ key: "", bothSet: false });
  });

  it("reads the key from its file", () => {
    const source = fromPath(file("app.pem"));

    expect(source).toEqual({ key: PRIVATE_KEY, bothSet: false });
    expect(formatGitHubPrivateKey(source.key)).toBe(PRIVATE_KEY.trim());
  });

  it("resolves a relative path from the working directory, spaces trimmed", () => {
    const relative = path.relative(process.cwd(), file("app.pem"));

    expect(fromPath(` ${relative} `).key).toBe(PRIVATE_KEY);
  });

  it("still reads the key from GITHUB_PRIVATE_KEY, line breaks escaped or not", () => {
    for (const value of [PRIVATE_KEY, PRIVATE_KEY.replaceAll("\n", "\\n")]) {
      expect(loadGitHubPrivateKey({ GITHUB_PRIVATE_KEY: value })).toEqual({
        key: value.trim(),
        bothSet: false,
      });
    }
  });

  it("uses the file when both are set, even with a broken value", () => {
    for (const value of [PRIVATE_KEY, "not-a-key"]) {
      expect(
        loadGitHubPrivateKey({
          GITHUB_PRIVATE_KEY_PATH: file("app.pem"),
          GITHUB_PRIVATE_KEY: value,
        }),
      ).toEqual({ key: PRIVATE_KEY, bothSet: true });
    }
  });

  it("never falls back to the value when the file cannot be used", () => {
    expect(
      loadGitHubPrivateKey({
        GITHUB_PRIVATE_KEY_PATH: file("absent.pem"),
        GITHUB_PRIVATE_KEY: PRIVATE_KEY,
      }),
    ).toEqual({
      key: "",
      problem:
        "GITHUB_PRIVATE_KEY_PATH names no file: the GitHub App cannot sign in",
      bothSet: true,
    });
  });

  it("refuses a path that names no file", () => {
    expect(fromPath(file("absent.pem"))).toEqual({
      key: "",
      problem:
        "GITHUB_PRIVATE_KEY_PATH names no file: the GitHub App cannot sign in",
      bothSet: false,
    });
  });

  it("refuses a path that names a directory", () => {
    expect(fromPath(file("folder.pem"))).toEqual({
      key: "",
      problem:
        "GITHUB_PRIVATE_KEY_PATH cannot be read (EISDIR): the GitHub App cannot sign in",
      bothSet: false,
    });
  });

  // root reads a file whatever its mode
  it.skipIf(process.getuid?.() === 0)(
    "refuses a file the service may not read",
    () => {
      expect(fromPath(file("locked.pem"))).toEqual({
        key: "",
        problem:
          "GITHUB_PRIVATE_KEY_PATH cannot be read (EACCES): the GitHub App cannot sign in",
        bothSet: false,
      });
    },
  );

  it.each([
    ["text", "text.pem"],
    ["a public key", "public.pem"],
  ])("refuses a file that holds %s", (_, name) => {
    expect(fromPath(file(name))).toEqual({
      key: "",
      problem:
        "GITHUB_PRIVATE_KEY_PATH does not hold a readable private key: the GitHub App cannot sign in",
      bothSet: false,
    });
  });

  it("refuses a value that is not a key", () => {
    expect(loadGitHubPrivateKey({ GITHUB_PRIVATE_KEY: "not-a-key" })).toEqual({
      key: "",
      problem:
        "GITHUB_PRIVATE_KEY is not a readable private key: the GitHub App cannot sign in",
      bothSet: false,
    });
  });

  it("never writes the key, its file content nor its path in a problem", () => {
    const secretPath = path.join(dir, "do-not-print-this-path.pem");
    const problems = [
      fromPath(secretPath),
      fromPath(file("text.pem")),
      loadGitHubPrivateKey({ GITHUB_PRIVATE_KEY: "do-not-print-this-key" }),
    ].map(({ problem }) => problem ?? "");

    for (const problem of problems) {
      expect(problem).not.toBe("");
      expect(problem).not.toContain("do-not-print");
      expect(problem).not.toContain("not a key");
      expect(problem).not.toContain(dir);
    }
  });
});
