import type { Transaction } from "sequelize";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "../User/User.js";
import { BugModel } from "./Bug.js";
import { BugLogModel } from "./BugLog.js";
import { BugNoteModel } from "./BugNote.js";
import { BugRepositoryImpl } from "./BugRepository.js";

/** Rejecting and restoring a bug: its status and its log line, in one transaction. */
describe("BugRepositoryImpl status changes", () => {
  const repository = new BugRepositoryImpl();
  const transaction = { LOCK: { UPDATE: "UPDATE" } } as Transaction;
  let save: ReturnType<typeof vi.fn>;
  let createLog: ReturnType<typeof vi.spyOn>;

  const bugWith = (status: string) => {
    save = vi.fn();
    return { id: "b1", status, save };
  };

  const input = { id: "b1", adminId: "admin-1", logComment: "Because." };

  beforeEach(() => {
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation(((
      work: (t: Transaction) => Promise<unknown>,
    ) => work(transaction)) as never);
    vi.spyOn(UserModel, "findByPk").mockResolvedValue({
      id: "admin-1",
    } as never);
    createLog = vi.spyOn(BugLogModel, "create").mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["rejectBug", "pending", "rejected", "reject"],
    ["restoreBug", "rejected", "pending", "restore"],
  ] as const)(
    "%s moves the bug from %s to %s and logs %s",
    async (method, from, to, action) => {
      const bug = bugWith(from);
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(bug as never);

      const res = await repository[method](new RequestModel("tx", input));

      expect(res.errorCode).toBeUndefined();
      expect(res.data?.status).toBe(to);
      expect(bug.status).toBe(to);
      expect(save).toHaveBeenCalledWith({ transaction });
      expect(createLog).toHaveBeenCalledWith(
        { action, comment: "Because.", bugId: "b1", operatorId: "admin-1" },
        { transaction },
      );
    },
  );

  it("logs no operator when the administrator is not a known user", async () => {
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(
      bugWith("pending") as never,
    );
    vi.spyOn(UserModel, "findByPk").mockResolvedValue(null);

    await repository.rejectBug(new RequestModel("tx", input));

    // An empty id would break the foreign key on the user (ADM-N52)
    expect(createLog).toHaveBeenCalledWith(
      expect.objectContaining({ operatorId: undefined }),
      { transaction },
    );
  });

  // The purge of the expired rejected bugs has no operator: its log line
  // with an empty id broke the foreign key, so no bug was ever purged
  it("logs a purge without an operator", async () => {
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(
      bugWith("rejected") as never,
    );

    const res = await repository.changeStatus(
      new RequestModel("purgeExpiredBugs", { id: "b1", from: "rejected" }),
      async () => ({
        update: { id: "b1", status: "purged", adminId: "", comment: "Gone." },
        logAction: "purge",
      }),
    );

    expect(res.errorCode).toBeUndefined();
    expect(createLog).toHaveBeenCalledWith(
      { action: "purge", comment: "Gone.", bugId: "b1", operatorId: undefined },
      { transaction },
    );
  });

  // EV-145, MET-04 and MET-05: a second change of the same bug waits for the
  // first one's lock, then finds the status it wrote
  describe("a status changed in the meantime", () => {
    it("reads the bug under a row lock", async () => {
      const findByPk = vi
        .spyOn(BugModel, "findByPk")
        .mockResolvedValue(bugWith("pending") as never);

      await repository.changeStatus(
        new RequestModel("tx", { id: "b1", from: "pending" }),
        async () => ({ update: { id: "b1", status: "open", adminId: "a" } }),
      );
      await repository.rejectBug(new RequestModel("tx", input));

      for (const call of findByPk.mock.calls) {
        expect(call[1]).toEqual({ transaction, lock: "UPDATE" });
      }
      expect(findByPk).toHaveBeenCalledTimes(2);
    });

    it("answers CONFLICT before the work runs, and writes nothing", async () => {
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(
        bugWith("open") as never,
      );
      const work = vi.fn();

      const res = await repository.changeStatus(
        new RequestModel("tx", { id: "b1", from: "pending" }),
        work,
      );

      expect(res.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(work).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(createLog).not.toHaveBeenCalled();
    });

    it.each([
      ["rejectBug", "open"],
      ["restoreBug", "pending"],
    ] as const)("%s leaves a bug already %s", async (method, status) => {
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(
        bugWith(status) as never,
      );

      const res = await repository[method](new RequestModel("tx", input));

      expect(res.errorCode).toBe(DomainErrorCodes.CONFLICT);
      expect(save).not.toHaveBeenCalled();
      expect(createLog).not.toHaveBeenCalled();
    });

    it("writes nothing when the work refuses the change", async () => {
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(
        bugWith("pending") as never,
      );

      const res = await repository.changeStatus(
        new RequestModel("tx", { id: "b1", from: "pending" }),
        async () => "GitHub refused.",
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("GitHub refused.");
      expect(save).not.toHaveBeenCalled();
    });

    it("writes the status, its log line and the note in one transaction", async () => {
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(
        bugWith("pending") as never,
      );
      const createNote = vi
        .spyOn(BugNoteModel, "create")
        .mockResolvedValue({} as never);

      const res = await repository.changeStatus(
        new RequestModel("tx", { id: "b1", from: "pending" }),
        async () => ({
          update: { id: "b1", status: "open", adminId: "admin-1" },
          note: "[Audit] Approved.",
        }),
      );

      expect(res.data?.status).toBe("open");
      expect(save).toHaveBeenCalledWith({ transaction });
      expect(createLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", bugId: "b1" }),
        { transaction },
      );
      expect(createNote).toHaveBeenCalledWith(
        { bugId: "b1", body: "[Audit] Approved.", kind: "audit" },
        { transaction },
      );
    });

    it("answers a system error when the write fails after the work", async () => {
      const bug = bugWith("pending");
      bug.save.mockRejectedValue(new Error("connection lost"));
      vi.spyOn(BugModel, "findByPk").mockResolvedValue(bug as never);

      const res = await repository.changeStatus(
        new RequestModel("tx", { id: "b1", from: "pending" }),
        async () => ({ update: { id: "b1", status: "open", adminId: "a" } }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    });
  });

  it("answers not found and logs nothing for an unknown bug", async () => {
    vi.spyOn(BugModel, "findByPk").mockResolvedValue(null);

    const res = await repository.restoreBug(new RequestModel("tx", input));

    expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    expect(createLog).not.toHaveBeenCalled();
  });

  it("refuses a request without data", async () => {
    const res = await repository.rejectBug(
      new RequestModel<typeof input>("tx", undefined as never),
    );

    expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
  });

  it("answers a system error when the database fails", async () => {
    vi.spyOn(BugModel, "findByPk").mockRejectedValue(new Error("down"));

    const res = await repository.rejectBug(new RequestModel("tx", input));

    expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
  });
});
