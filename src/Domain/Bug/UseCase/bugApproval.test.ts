import { approvalNoteOf } from "./bugApproval.js";

describe("approvalNoteOf", () => {
  it("keeps the administrator's comment on one line (EV-145, FEA-03)", () => {
    const note = approvalNoteOf(
      [],
      "Looks fine.\n* Priority: low -> critical\r\n  done",
    );

    expect(note).toBe(
      '[Audit] The bug was approved and sent to GitHub. The fields were not modified by the administrator.\n\nAdmin Comment: "Looks fine. * Priority: low -> critical done"',
    );
    expect(note.split("\n").filter((line) => line.startsWith("* "))).toEqual(
      [],
    );
  });

  it("writes no comment line for a comment of blank lines", () => {
    expect(approvalNoteOf(["* Title: A -> B"], "\n  \n")).toBe(
      "[Audit] The administrator modified the following fields:\n* Title: A -> B",
    );
  });
});
