import type { Transaction } from "sequelize";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { BugModel } from "./Bug.js";
import { BugRepositoryImpl } from "./BugRepository.js";

/**
 * The GitHub sync saves a bug only when GitHub changed it: the database reads
 * a missing value back as NULL, GitHub leaves it out (2026-11-25).
 */
describe("BugRepositoryImpl.saveOrUpdateBug on a synchronized bug", () => {
  const repository = new BugRepositoryImpl();
  const createdAt = new Date("2026-11-01T10:00:00.000Z");

  // The row as PostgreSQL gives it back: NULL where nothing was given
  const savedRow = (overrides: Record<string, unknown> = {}) =>
    BugModel.build(
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Crash on save",
        description: "No description provided.",
        priority: "medium",
        status: "open",
        githubRepo: "variamosple/VariaMosPLE",
        gitIssueNumber: 7,
        githubCreator: "System",
        githubHtmlUrl: "",
        githubAssignee: null,
        githubCreatedAt: createdAt,
        createdAt,
        updatedAt: createdAt,
        ...overrides,
      } as never,
      { isNewRecord: false },
    );

  // The bug read from the issue: no assignee is undefined
  const fromGitHub = (assignee?: string) =>
    Bug.builder()
      .setTitle("Crash on save")
      .setDescription("No description provided.")
      .setPriority("medium")
      .setStatus("open")
      .setGithubRepo("variamosple/VariaMosPLE")
      .setGitIssueNumber(7)
      .setGithubCreator("System")
      .setGithubHtmlUrl("")
      .setGithubAssignee(assignee)
      .setCreatedAt(createdAt)
      .build();

  const transaction = { LOCK: { UPDATE: "UPDATE" } } as Transaction;

  const syncWith = async (row: BugModel, bug: Bug, statusReadAs?: string) => {
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation(((
      work: (t: Transaction) => Promise<unknown>,
    ) => work(transaction)) as never);
    const findOne = vi.spyOn(BugModel, "findOne").mockResolvedValue(row);
    const save = vi.spyOn(row, "save").mockResolvedValue(row);
    const response = await repository.saveOrUpdateBug(
      new RequestModel("tx", bug),
      statusReadAs,
    );
    return { response, save, findOne };
  };

  // EV-145, MET-12: the statuses are read at the start of the pass; an
  // administrator may change one before its issue is saved
  describe("a status changed during the pass", () => {
    const fromGitHubWith = (status: string) => {
      const bug = fromGitHub();
      bug.status = status;
      return bug;
    };

    it("reads the row under the lock a status change takes", async () => {
      const { findOne } = await syncWith(savedRow(), fromGitHub(), "open");

      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({ transaction, lock: "UPDATE" }),
      );
    });

    it("keeps the status an administrator set meanwhile", async () => {
      // Read in progress, closed by an administrator before the save
      const row = savedRow({ status: "closed" });

      const { response, save } = await syncWith(
        row,
        fromGitHubWith("in_progress"),
        "in_progress",
      );

      expect(row.status).toBe("closed");
      expect(save).not.toHaveBeenCalled();
      expect(response.data).toEqual({ created: false, updated: false });
    });

    it("still copies the other fields of that issue", async () => {
      const row = savedRow({ status: "closed" });

      await syncWith(row, fromGitHub("alice"), "in_progress");

      expect(row.status).toBe("closed");
      expect(row.githubAssignee).toBe("alice");
    });

    it("writes the status computed from the status still stored", async () => {
      const row = savedRow({ status: "in_progress" });

      const { save } = await syncWith(
        row,
        fromGitHubWith("closed"),
        "in_progress",
      );

      expect(row.status).toBe("closed");
      expect(save).toHaveBeenCalledWith({ transaction });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not save an unassigned issue that did not change", async () => {
    const { response, save } = await syncWith(savedRow(), fromGitHub());

    expect(response.errorCode).toBeUndefined();
    expect(response.data).toEqual({ created: false, updated: false });
    expect(save).not.toHaveBeenCalled();
  });

  it("saves the bug when the issue gets an assignee", async () => {
    const row = savedRow();
    const { response, save } = await syncWith(row, fromGitHub("alice"));

    expect(response.data).toEqual({ created: false, updated: true });
    expect(save).toHaveBeenCalledOnce();
    expect(row.githubAssignee).toBe("alice");
  });

  it("saves the bug when the issue loses its assignee", async () => {
    const row = savedRow({ githubAssignee: "alice" });
    const { response, save } = await syncWith(row, fromGitHub());

    expect(response.data).toEqual({ created: false, updated: true });
    expect(save).toHaveBeenCalledOnce();
    expect(row.githubAssignee).toBeNull();
  });

  it("saves the bug when GitHub changed its creation date", async () => {
    const row = savedRow({ githubCreatedAt: null });
    const { response, save } = await syncWith(row, fromGitHub());

    expect(response.data).toEqual({ created: false, updated: true });
    expect(save).toHaveBeenCalledOnce();
    expect(row.githubCreatedAt).toEqual(createdAt);
  });
});
