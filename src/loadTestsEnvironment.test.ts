import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSecrets } from "#src/common/requiredSecrets.js";

/**
 * The load test environment (load-tests/up.sh) runs the admin as in
 * production, so its start check refuses it as soon as a required variable
 * is missing. That broke the bench once without anyone seeing it until the
 * next campaign: this test fails in the pull request that adds a variable to
 * the production list without giving it to the bench.
 */
const upScript = readFileSync("load-tests/up.sh", "utf8");

/** The `docker run` of the admin, up to its image. */
const adminRun = /docker run [^\n]*--name ev92-admin[\s\S]*?"\$IMAGE"/.exec(
  upScript,
)?.[0];

/** The variables the admin gets, by name: `-e NAME=value` or `-e NAME`. */
const adminVariables = [
  ...(adminRun ?? "").matchAll(/-e ([A-Z][A-Z0-9_]*)(?:=(\S*))?/g),
].map(([, name, value]) => ({ name, value }));

// up.sh writes a throwaway key to a file at each start; any readable key in
// a file of this test stands for it
let keyDir = "";
let throwawayKeyFile = "";

beforeAll(() => {
  keyDir = mkdtempSync(join(tmpdir(), "load-tests-key-"));
  throwawayKeyFile = join(keyDir, "github-app.pem");
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  writeFileSync(throwawayKeyFile, key, { mode: 0o600 });
});

afterAll(() => {
  rmSync(keyDir, { recursive: true, force: true });
});

describe("load test environment", () => {
  it("runs the admin in production", () => {
    expect(adminRun).toBeDefined();
    expect(adminVariables).toContainEqual({
      name: "NODE_ENV",
      value: "production",
    });
  });

  it("gives the admin every variable the production start check requires", () => {
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      adminVariables.map(({ name, value }) => [
        name,
        name === "GITHUB_PRIVATE_KEY_PATH"
          ? throwawayKeyFile
          : (value ?? "set"),
      ]),
    );

    expect(checkSecrets(env, "production").errors).toEqual([]);
  });

  it("marks its database as a test one, which production mode requires", () => {
    const marker =
      /ALTER DATABASE \\"VariamosDB\\" SET variamos\.environment = '(\w+)'/.exec(
        upScript,
      );

    expect(marker?.[1]).toBeDefined();
    expect(marker?.[1]).not.toBe("production");
  });

  it("gives the GitHub App key as a file, as production does (EV-14)", () => {
    const names = adminVariables.map(({ name }) => name);

    expect(names).toContain("GITHUB_PRIVATE_KEY_PATH");
    expect(names).not.toContain("GITHUB_PRIVATE_KEY");
  });
});
