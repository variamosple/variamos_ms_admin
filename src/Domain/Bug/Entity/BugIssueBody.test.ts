import { approvedIssueOf } from "../UseCase/bugApproval.js";
import { Bug } from "./Bug.js";
import { isReworded, reportTextOf } from "./BugIssueBody.js";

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
