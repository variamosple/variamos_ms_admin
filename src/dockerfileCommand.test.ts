import { readFileSync } from "node:fs";

/**
 * The container runs node itself, so that it gets the SIGTERM of docker
 * stop (ADM-N21): its command must stay the "start" script of package.json.
 */
describe("Dockerfile command", () => {
  it("runs the start script of package.json with node, not npm", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: { start: string };
    };
    const cmd = /^CMD (\[.*\])$/m.exec(dockerfile)?.[1];

    expect(cmd).toBeDefined();
    expect(JSON.parse(cmd ?? "[]")).toEqual(
      packageJson.scripts.start.split(" "),
    );
  });

  // EV-75 lot 4: the tag says which image, the digest fixes its bytes, and
  // Dependabot moves the digest of both stages in one pull request
  it("pins both stages to the same base image by tag and digest", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const images = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map(
      (match) => match[1],
    );

    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image).toMatch(/^node:26-alpine@sha256:[0-9a-f]{64}$/);
    }
    expect(new Set(images).size).toBe(1);
  });
});
