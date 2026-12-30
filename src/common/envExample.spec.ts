import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { GITHUB_PRIVATE_KEY_PATH } from "#src/Infrastructure/GitHub/githubPrivateKey.js";
import { ALLOW_REMOTE_WRITES_VARIABLE } from "./automaticWrites.js";

/**
 * env/development.env.example names every variable the service reads, and
 * only those (EV-148, INF-09): the README tells to copy it, so a missing
 * name is a setting nobody finds, and a stale one a setting that does
 * nothing. The names come from the source files, not from the tests.
 */
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

// Read by variamos-security, not by src/
const READ_BY_THE_SECURITY_PACKAGE = [
  "VARIAMOS_PRIVATE_KEY_PATH",
  "VARIAMOS_PUBLIC_KEY_PATH",
  "VARIAMOS_PREVIOUS_PUBLIC_KEY_PATH",
  "VARIAMOS_JWT_EXP_IN_SECONDS",
  "VARIAMOS_JWT_ISSUER",
  "VARIAMOS_JWT_AUDIENCE",
  "VARIAMOS_JWT_CLAIMS_MODE",
];

// Read only to warn that they are no longer used
const ABANDONED = ["CORS_ALLOWED_ORIGINS_PATTERNS", "GITHUB_PRIVATE_KEY"];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return /\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name)
      ? [fullPath]
      : [];
  });
}

function namesReadBySource(): Set<string> {
  // Read by the name a constant holds (env[NAME]), which the pattern below
  // does not see
  const names = new Set([
    ...READ_BY_THE_SECURITY_PACKAGE,
    ALLOW_REMOTE_WRITES_VARIABLE,
    GITHUB_PRIVATE_KEY_PATH,
  ]);
  // process.env.NAME, process.env["NAME"], or envNumber("NAME", …) of EnvVars
  const reads =
    /\benv(?:\.([A-Z][A-Z0-9_]+)|\["([A-Z][A-Z0-9_]+)"\])|\benvNumber\(\s*"([A-Z][A-Z0-9_]+)"/g;
  const files = sourceFiles(path.join(root, "src"));
  for (const file of files) {
    const matches = fs.readFileSync(file, "utf8").matchAll(reads);
    for (const [, dotted, bracketed, numeric] of matches) {
      const name = dotted ?? bracketed ?? numeric;
      if (name) names.add(name);
    }
  }
  for (const name of ABANDONED) names.delete(name);
  return names;
}

// Set or left as a commented line
function namesOfTheExample(): Set<string> {
  const text = fs.readFileSync(
    path.join(root, "env/development.env.example"),
    "utf8",
  );
  const names = [...text.matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gm)];
  return new Set(names.flatMap(([, name]) => (name ? [name] : [])));
}

describe("env/development.env.example (EV-148, INF-09)", () => {
  const read = namesReadBySource();
  const documented = namesOfTheExample();

  it("names every variable the service reads", () => {
    expect([...read].filter((name) => !documented.has(name))).toEqual([]);
  });

  it("names no variable the service does not read", () => {
    expect([...documented].filter((name) => !read.has(name))).toEqual([]);
  });

  it("finds the variables in the source files", () => {
    expect(read).toContain("CORS_ALLOWED_ORIGINS");
    expect(read).toContain("DB_HOST");
  });
});
