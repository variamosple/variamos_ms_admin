import { approvedIssueOf } from "../UseCase/bugApproval.js";
import { Bug } from "./Bug.js";
import { isReworded, publicTextOf, reportTextOf } from "./BugIssueBody.js";

/**
 * EV-19, MET-06: the GitHub sync copies the issue body, footer included,
 * into the description; a bug is reworded only when its text changed.
 */
describe("reportTextOf", () => {
  const bug = (description: string, createdById?: string) =>
    Bug.builder()
      .setTitle("Typo")
      .setDescription(description)
      .setPriority("high")
      .setCategory("UI")
      .setComponent("admin")
      .setStatus("pending")
      .setCreatedById(createdById)
      .setAttachments([
        { id: 1, filePath: "bugs/a.png", fileType: "image/png", bugId: "b" },
      ])
      .build();

  it.each([
    ["an account", "user-1"],
    ["a guest", undefined],
  ])("reads back the text of an issue reported by %s", (_, createdById) => {
    const { body } = approvedIssueOf(
      bug("Line one\nLine two", createdById),
      'Looks "real"',
    );

    expect(body).not.toBe("Line one\nLine two");
    expect(reportTextOf(body)).toBe("Line one\nLine two");
  });

  it("reads the text put in place of an empty description as empty", () => {
    // A bug built before the description became required
    const empty = bug("Any");
    empty.description = "";
    const { body } = approvedIssueOf(empty, undefined);

    expect(body.startsWith("No description provided.")).toBe(true);

    expect(reportTextOf(body)).toBe("");
  });

  it("keeps a text without footer, its line ends read as \\n", () => {
    expect(reportTextOf("  Steps:\r\n1. open\r\n")).toBe("Steps:\n1. open");
  });

  it("cuts at the last footer only", () => {
    const text = "Quoted:\n\n---\n*Reported from VariaMos*\nend";

    expect(reportTextOf(`${text}\n\n---\n*Reported by a guest*\n*x*`)).toBe(
      text,
    );
  });
});

describe("isReworded", () => {
  it("is undefined when no original is kept", () => {
    expect(isReworded({ title: "A", description: "B" })).toBeUndefined();
  });

  it("is false when only the footer of the issue was added", () => {
    expect(
      isReworded({
        title: "Typo ",
        description:
          "On the home page\n\n---\n*Reported from VariaMos*\n*Priority: low*",
        originalTitle: "Typo",
        originalDescription: "On the home page",
      }),
    ).toBe(false);
  });

  it.each([
    ["the title", { title: "Typo in the header", description: "On home" }],
    ["the text", { title: "Typo", description: "On the home page" }],
  ])("is true when %s changed", (_, current) => {
    expect(
      isReworded({
        ...current,
        originalTitle: "Typo",
        originalDescription: "On home",
      }),
    ).toBe(true);
  });

  it("is false when the issue only made the links and mentions inert", () => {
    const original = "See https://example.invalid, @ana and [doc](www.x.io)";
    const { body } = approvedIssueOf(
      Bug.builder()
        .setTitle("Typo")
        .setDescription(original)
        .setStatus("open")
        .setCreatedById("user-1")
        .build(),
      undefined,
    );

    // The sync copies the body of the issue into the description
    expect(
      isReworded({
        title: "Typo",
        description: body,
        originalTitle: "Typo",
        originalDescription: original,
      }),
    ).toBe(false);
  });

  it("is computed by each bug from its fields", () => {
    const bug = Bug.builder()
      .setTitle("Clean title")
      .setDescription("Clean text")
      .setOriginalTitle("Raw title, call me at 555-0100")
      .setOriginalDescription("Clean text")
      .setPriority("low")
      .setStatus("open")
      .build();

    expect(bug.reworded).toBe(true);
  });
});

/**
 * EV-145, FEA-20: the text of a public issue notifies no one, makes no link,
 * shows no remote image and renders no HTML tag, and still reads the same.
 */
describe("publicTextOf", () => {
  const ZERO_WIDTH_SPACE = "\u200B";

  it.each([
    ["a mention", "Ping @ana", `Ping @${ZERO_WIDTH_SPACE}ana`],
    [
      "a team mention",
      "@org/maintainers help",
      `@${ZERO_WIDTH_SPACE}org/maintainers help`,
    ],
    [
      "an address",
      "Go to https://x.invalid/a",
      `Go to https:${ZERO_WIDTH_SPACE}//x.invalid/a`,
    ],
    [
      "a bare www address",
      "Go to www.x.invalid",
      `Go to www${ZERO_WIDTH_SPACE}.x.invalid`,
    ],
    [
      "a link",
      "[the login page](https://x.invalid)",
      `the login page (https:${ZERO_WIDTH_SPACE}//x.invalid)`,
    ],
    [
      "a remote image",
      "![logo](//x.invalid/a.png)",
      "logo (//x.invalid/a.png)",
    ],
    [
      "a link definition",
      "[a]: https://x.invalid",
      `\\[a]: https:${ZERO_WIDTH_SPACE}//x.invalid`,
    ],
    [
      "an HTML tag",
      '<img src="//x.invalid/a.png"><a href="//x.invalid">x</a>',
      `<${ZERO_WIDTH_SPACE}img src="//x.invalid/a.png"><${ZERO_WIDTH_SPACE}a href="//x.invalid">x<${ZERO_WIDTH_SPACE}/a>`,
    ],
    [
      "a nested link",
      "[[x](https://a.invalid)](https://b.invalid)",
      `x (https:${ZERO_WIDTH_SPACE}//a.invalid) (https:${ZERO_WIDTH_SPACE}//b.invalid)`,
    ],
  ])("makes %s inert", (_, text, expected) => {
    expect(publicTextOf(text)).toBe(expected);
  });

  it("is applied to the issue of an approved bug", () => {
    const { title, body } = approvedIssueOf(
      Bug.builder()
        .setTitle("Login @ana")
        .setDescription("See https://x.invalid @org/team")
        .setStatus("pending")
        .build(),
      undefined,
    );

    // GitHub renders no mention or link in a title
    expect(title).toBe("Login @ana");
    expect(body).toMatch(
      new RegExp(
        `^See https:${ZERO_WIDTH_SPACE}//x\\.invalid @${ZERO_WIDTH_SPACE}org/team\n`,
      ),
    );
  });

  it("keeps an e-mail address, a comparison and plain text", () => {
    const text = "Mail ana@example.com when a < b, at 2 @ 3 pm.";

    expect(publicTextOf(text)).toBe(text);
  });

  it("leaves code as written", () => {
    const text =
      "Run `curl https://x.invalid @a`:\n```\n<div>@b https://y.invalid</div>\n```\nthen @c";

    expect(publicTextOf(text)).toBe(
      `Run \`curl https://x.invalid @a\`:\n\`\`\`\n<div>@b https://y.invalid</div>\n\`\`\`\nthen @${ZERO_WIDTH_SPACE}c`,
    );
  });

  it.each([
    "Ping @ana at https://x.invalid and [d](www.y.invalid) <b>x</b>",
    "[[x](https://a.invalid)](https://b.invalid)\n[r]: //z.invalid",
    "it`s https://x.invalid then `@a` and ```\n@b",
  ])("changes nothing when applied again: %j", (text) => {
    const once = publicTextOf(text);

    expect(publicTextOf(once)).toBe(once);
  });
});

describe("isReworded, one original kept (TST-BACK-07)", () => {
  it("compares the title alone when only the original title is kept", () => {
    expect(
      isReworded({ title: "Typo", description: "B", originalTitle: " Typo " }),
    ).toBe(false);
    expect(
      isReworded({ title: "Typo!", description: "B", originalTitle: "Typo" }),
    ).toBe(true);
  });

  it("compares the text alone when only the original text is kept", () => {
    expect(
      isReworded({ title: "A", description: "B", originalDescription: "B" }),
    ).toBe(false);
    expect(
      isReworded({ title: "A", description: "C", originalDescription: "B" }),
    ).toBe(true);
  });
});

describe("publicTextOf, link definitions (TST-BACK-07)", () => {
  const ZERO_WIDTH_SPACE = "\u200B";

  it("shows a link definition with a long name as text", () => {
    expect(publicTextOf("[docs]: https://x.invalid")).toBe(
      `\\[docs]: https:${ZERO_WIDTH_SPACE}//x.invalid`,
    );
  });
});

describe("publicTextOf and isReworded linear performance", () => {
  it("neutralizes 65 KB of deeply nested inline links in under 50 ms", () => {
    const depth = 13_000;
    const payload = `${"[".repeat(depth)}x${"](y)".repeat(depth)}`;
    expect(payload.length).toBeGreaterThanOrEqual(65_000);

    const start = performance.now();
    const result = publicTextOf(payload);
    const elapsedMs = performance.now() - start;

    expect(result).toBe(`x${" (y)".repeat(depth)}`);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("handles 65 KB of unclosed link openers without quadratic scanning", () => {
    const payload = "[a](".repeat(16_250);
    expect(payload.length).toBeGreaterThanOrEqual(65_000);

    const start = performance.now();
    const result = publicTextOf(payload);
    const elapsedMs = performance.now() - start;

    expect(result).toBe(payload);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("short-circuits isReworded when originalDescription equals description", () => {
    const payload = `${"[".repeat(13_000)}x${"](y)".repeat(13_000)}`;

    const start = performance.now();
    const changed = isReworded({
      title: "Same",
      description: payload,
      originalTitle: "Same",
      originalDescription: payload,
    });
    const elapsedMs = performance.now() - start;

    expect(changed).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });
});
