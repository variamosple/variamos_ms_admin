import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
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

// up.sh makes a throwaway key at each start; any readable key stands for it
const THROWAWAY_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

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
        value ?? (name === "GITHUB_PRIVATE_KEY" ? THROWAWAY_KEY : "set"),
      ]),
    );

    expect(checkSecrets(env, "production").errors).toEqual([]);
  });
});
