import type { Transaction } from "sequelize";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "../User/User.js";
import { BugModel } from "./Bug.js";
import { BugLogModel } from "./BugLog.js";
import { BugRepositoryImpl } from "./BugRepository.js";
import { bugFromRow } from "./bugRows.js";

/**
 * The title and text first reported (EV-19): written once, at the creation,
 * then never changed, neither by an administrator nor by the GitHub sync.
 */
describe("BugRepositoryImpl keeps the original report", () => {
  const repository = new BugRepositoryImpl();
  const transaction = { LOCK: { UPDATE: "UPDATE" } } as Transaction;
  const createdAt = new Date("2026-11-01T10:00:00.000Z");

  // A saved row, reworded by an administrator after the report
  const savedRow = () =>
    BugModel.build(
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "The editor freezes after the third model",
        description: "Steps: open three models.",
        originalTitle: "editor broken!!",
        originalDescription: "it freezes",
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
      } as never,
      // raw: the row starts with no change, as one read from the database
      { isNewRecord: false, raw: true },
    );

  const fromGitHub = (title: string, description: string) =>
    Bug.builder()
      .setTitle(title)
      .setDescription(description)
      .setPriority("medium")
      .setStatus("open")
      .setGithubRepo("variamosple/VariaMosPLE")
      .setGitIssueNumber(7)
      .setGithubCreator("System")
      .setGithubHtmlUrl("")
      .setCreatedAt(createdAt)
      .build();

  beforeEach(() => {
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation(((
      work: (t: Transaction) => Promise<unknown>,
    ) => work(transaction)) as never);
    vi.spyOn(UserModel, "findByPk").mockResolvedValue(null);
    vi.spyOn(BugLogModel, "create").mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes the reported title and text as the originals", async () => {
    const create = vi
      .spyOn(BugModel, "create")
      .mockResolvedValue({ id: "b1" } as never);
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(savedRow());

    await repository.createBug(
      new RequestModel("tx", {
        title: "editor broken!!",
        description: "it freezes",
        priority: "medium",
        category: "Editor",
        createdById: "",
        reporterEmail: "reporter@example.com",
        status: "pending",
        logComment: "Reported.",
      }),
    );

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "editor broken!!",
        description: "it freezes",
        originalTitle: "editor broken!!",
        originalDescription: "it freezes",
      }),
      { transaction },
    );
  });

  it("takes the first text of an issue opened on GitHub as the original", async () => {
    vi.spyOn(BugModel, "findOne").mockResolvedValue(null);
    const create = vi.spyOn(BugModel, "create").mockResolvedValue({} as never);

    const res = await repository.saveOrUpdateBug(
      new RequestModel("tx", fromGitHub("Opened on GitHub", "Its body")),
    );

    expect(res.data).toEqual({ created: true, updated: false });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        originalTitle: "Opened on GitHub",
        originalDescription: "Its body",
      }),
      { transaction },
    );
  });

  it("leaves the originals when an administrator rewords the bug", async () => {
    const row = savedRow();
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(row);
    vi.spyOn(row, "save").mockResolvedValue(row);

    const res = await repository.changeStatus(
      new RequestModel("tx", { id: row.id ?? "", from: "open" }),
      async () => ({
        update: {
          id: row.id ?? "",
          status: "open",
          adminId: "admin-1",
          title: "Reworded title",
          description: "Reworded text",
        },
      }),
    );

    expect(res.errorCode).toBeUndefined();
    expect(row.title).toBe("Reworded title");
    expect(row.description).toBe("Reworded text");
    expect(row.originalTitle).toBe("editor broken!!");
    expect(row.originalDescription).toBe("it freezes");
    expect(row.changed()).toEqual(["title", "description"]);
  });

  it("leaves the originals when GitHub renames the issue", async () => {
    const row = savedRow();
    vi.spyOn(BugModel, "findOne").mockResolvedValue(row);
    const save = vi.spyOn(row, "save").mockResolvedValue(row);

    const res = await repository.saveOrUpdateBug(
      new RequestModel("tx", fromGitHub("Renamed on GitHub", "New body")),
    );

    expect(res.data).toEqual({ created: false, updated: true });
    expect(save).toHaveBeenCalledOnce();
    expect(row.changed()).toEqual(["title", "description"]);
    expect(row.originalTitle).toBe("editor broken!!");
    expect(row.originalDescription).toBe("it freezes");
  });

  it("empties the originals at the purge", async () => {
    const row = savedRow();
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(row);
    vi.spyOn(row, "save").mockResolvedValue(row);

    const res = await repository.changeStatus(
      new RequestModel("tx", { id: row.id ?? "", from: "open" }),
      async () => ({
        update: {
          id: row.id ?? "",
          status: "purged",
          adminId: "",
          clearOriginalReport: true,
        },
      }),
    );

    expect(res.errorCode).toBeUndefined();
    expect(row.originalTitle).toBeNull();
    expect(row.originalDescription).toBeNull();
    expect(row.title).toBe("The editor freezes after the third model");
  });

  it("reads the originals back, none when the row has none", () => {
    const reworded = bugFromRow(savedRow()).build();
    const row = savedRow();
    row.originalTitle = null;
    row.originalDescription = null;
    const withoutOriginal = bugFromRow(row).build();

    expect(reworded.originalTitle).toBe("editor broken!!");
    expect(reworded.originalDescription).toBe("it freezes");
    expect(reworded.reworded).toBe(true);
    expect(withoutOriginal.originalTitle).toBeUndefined();
    expect(withoutOriginal.originalDescription).toBeUndefined();
    expect(withoutOriginal.reworded).toBeUndefined();
  });
});
