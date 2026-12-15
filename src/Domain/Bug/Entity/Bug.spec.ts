import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { Bug } from "./Bug.js";

describe("Bug Entity", () => {
  it("should successfully build a Bug entity using the builder", () => {
    const attachments = [
      { id: 1, filePath: "/a.png", fileType: "image/png", bugId: "bug-123" },
    ];
    const assignedAdmins = [{ id: "admin-1", name: "Admin One" }];

    const bug = Bug.builder()
      .setId("bug-123")
      .setTitle("Test Bug")
      .setDescription("Some description")
      .setPriority("low")
      .setCreatedById("user-cr")
      .setReporterEmail("reporter@ex.com")
      .setUpdatedById("user-up")
      .setUpdatedBy({ id: "user-up", name: "Updater" })
      .setAttachments(attachments)
      .setAssignedAdmins(assignedAdmins)
      .build();

    expect(bug.id).toBe("bug-123");
    expect(bug.title).toBe("Test Bug");
    expect(bug.priority).toBe("low");
    expect(bug.createdById).toBe("user-cr");
    expect(bug.reporterEmail).toBe("reporter@ex.com");
    expect(bug.updatedById).toBe("user-up");
    expect(bug.updatedBy?.name).toBe("Updater");
    expect(bug.attachments).toBe(attachments);
    expect(bug.assignedAdmins).toBe(assignedAdmins);
  });

  it("should throw an error for empty title", () => {
    expect(() => Bug.builder().setTitle("").build()).toThrow(
      "Bug title cannot be empty.",
    );
    expect(() => Bug.builder().setTitle("   ").build()).toThrow(
      "Bug title cannot be empty.",
    );
  });

  it("should throw an error for empty description", () => {
    expect(() => Bug.builder().setDescription("").build()).toThrow(
      "Bug description cannot be empty.",
    );
    expect(() => Bug.builder().setDescription("   ").build()).toThrow(
      "Bug description cannot be empty.",
    );
  });

  it("should throw an error for invalid priority", () => {
    const invalidPriority = "urgent" as "low";
    expect(() => Bug.builder().setPriority(invalidPriority).build()).toThrow(
      "Bug priority must be one of: low, medium, high, critical.",
    );
  });

  it("accepts a component of the list, or none", () => {
    expect(Bug.builder().setComponent("model").build().component).toBe("model");
    expect(Bug.builder().setComponent("").build().component).toBeUndefined();
  });

  it("refuses a component outside the list", () => {
    expect(() => Bug.builder().setComponent("kernel").build()).toThrow(
      "Bug component must be one of: language, model, microservice, admin, other.",
    );
  });

  describe("creatorName getter", () => {
    it("should return the name of the creator if createdBy is defined", () => {
      const bug = Bug.builder()
        .setCreatedBy({ id: "user-123", name: "John Doe" })
        .build();

      expect(bug.creatorName).toBe("John Doe");
    });

    it("should return 'Guest' if createdBy is not defined", () => {
      const bug = Bug.builder().build();

      expect(bug.creatorName).toBe("Guest");
    });
  });

  describe("status and reporter address (EV-47)", () => {
    it.each([
      "pending",
      "open",
      "in_progress",
      "resolved",
      "closed",
      "rejected",
      "purged",
    ])("accepts the status %s", (status) => {
      expect(Bug.builder().setStatus(status).build().status).toBe(status);
    });

    it("refuses a status outside the list", () => {
      expect(() => Bug.builder().setStatus("done").build()).toThrow(
        DomainError,
      );
      expect(() => Bug.builder().setStatus("Open").build()).toThrow(
        "Unknown bug status: Open.",
      );
    });

    it("refuses a malformed reporter address and keeps a clean one", () => {
      expect(() =>
        Bug.builder().setReporterEmail("not an address").build(),
      ).toThrow(DomainError);
      expect(
        Bug.builder().setReporterEmail(" Guest@Test.com ").build()
          .reporterEmail,
      ).toBe("guest@test.com");
      expect(
        Bug.builder().setReporterEmail(undefined).build().reporterEmail,
      ).toBeUndefined();
    });

    it("reads a stored address as it is and flags a malformed one", () => {
      const odd = Bug.builder().setStoredReporterEmail("guest at uni").build();
      const clean = Bug.builder()
        .setStoredReporterEmail(" Guest@Test.com ")
        .build();
      const none = Bug.builder().setStoredReporterEmail(undefined).build();

      expect([odd.reporterEmail, odd.reporterEmailValid]).toEqual([
        "guest at uni",
        false,
      ]);
      expect([clean.reporterEmail, clean.reporterEmailValid]).toEqual([
        "guest@test.com",
        true,
      ]);
      expect([none.reporterEmail, none.reporterEmailValid]).toEqual([
        undefined,
        undefined,
      ]);
    });
  });
});

describe("Bug, a stored status outside the list (TST-BACK-07)", () => {
  it("reads it as stored and flags it, without refusing the bug", () => {
    const bug = Bug.builder().setStoredStatus("archived").build();

    expect(bug.status).toBe("archived");
    expect(bug.statusValid).toBe(false);
  });

  it("flags a stored status of the list as valid", () => {
    const bug = Bug.builder().setStoredStatus("open").build();

    expect(bug.status).toBe("open");
    expect(bug.statusValid).toBe(true);
  });

  it("quotes at most 40 characters of a refused status", () => {
    const status = `${"x".repeat(40)}TAIL`;

    expect(() => Bug.builder().setStatus(status).build()).toThrow(
      `Unknown bug status: ${"x".repeat(40)}.`,
    );
  });
});
