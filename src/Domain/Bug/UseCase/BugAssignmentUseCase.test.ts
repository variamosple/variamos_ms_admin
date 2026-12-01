import { type MockProxy, mock } from "vitest-mock-extended";
import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { Bug, type BugUserRef } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugNote } from "#src/Domain/Bug/Entity/BugNote.js";
import type { IBugAssigneeRepository } from "#src/Domain/Bug/Repository/IBugAssigneeRepository.js";
import type { IBugNoteRepository } from "#src/Domain/Bug/Repository/IBugNoteRepository.js";
import type { IBugQueryRepository } from "#src/Domain/Bug/Repository/IBugQueryRepository.js";
import type { IBugAssignmentNotifier } from "#src/Domain/Bug/Service/IBugAssignmentNotifier.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  ASSIGNABLE_PERMISSION,
  BugAssignmentUseCase,
} from "./BugAssignmentUseCase.js";

const ANA = { id: "u-ana", name: "Ana" };
const BEN = { id: "u-ben", name: "Ben" };
const CAM = { id: "u-cam", name: "Cam" };

describe("BugAssignmentUseCase", () => {
  let repository: MockProxy<
    IBugQueryRepository & IBugNoteRepository & IBugAssigneeRepository
  >;
  let notifier: MockProxy<IBugAssignmentNotifier>;
  let journal: MockProxy<IActivityJournal>;
  let useCase: BugAssignmentUseCase;
  let logger: MockProxy<ILogger>;

  const bugAssignedTo = (...assignees: BugUserRef[]) =>
    Bug.builder()
      .setId("b1")
      .setTitle("Crash on save")
      .setStatus("open")
      .setAssignedAdmins(assignees)
      .build();

  const assign = (userIds: string[], bugId = "b1") =>
    useCase.setAssignees(new RequestModel("tx", { bugId, userIds }, "actor-1"));

  beforeEach(() => {
    logger = mock<ILogger>();
    repository = mock<
      IBugQueryRepository & IBugNoteRepository & IBugAssigneeRepository
    >();
    notifier = mock<IBugAssignmentNotifier>();
    journal = mock<IActivityJournal>();
    useCase = new BugAssignmentUseCase(
      { queries: repository, notes: repository, assignees: repository },
      notifier,
      journal,
      logger,
    );

    repository.findById.mockResolvedValue(
      new ResponseModel<Bug | null>("tx").withResponse(bugAssignedTo(ANA)),
    );
    repository.queryUsersWithPermission.mockResolvedValue(
      new ResponseModel<BugUserRef[]>("tx").withResponse([ANA, BEN, CAM]),
    );
    repository.setAssignees.mockImplementation(async (request) =>
      new ResponseModel<BugUserRef[]>("tx").withResponse(
        [ANA, BEN, CAM].filter((u) => request.data?.userIds.includes(u.id)),
      ),
    );
    notifier.notifyAssigned.mockResolvedValue();
    repository.createNote.mockResolvedValue(
      new ResponseModel<BugNote>("tx").withResponse({} as BugNote),
    );
  });

  const noteBody = () => repository.createNote.mock.calls[0]?.[0].data?.body;

  it("lists the enabled accounts that can update bugs", async () => {
    await useCase.queryAssignableUsers(new RequestModel("tx"));

    expect(repository.queryUsersWithPermission).toHaveBeenCalledWith(
      expect.objectContaining({ data: ASSIGNABLE_PERMISSION }),
    );
    expect(ASSIGNABLE_PERMISSION).toBe("bugs::update");
  });

  it("replaces the assignees, journals the change and notifies only the new ones", async () => {
    const res = await assign([ANA.id, BEN.id, BEN.id]);

    expect(res.errorCode).toBeUndefined();
    expect(res.data).toEqual([ANA, BEN]);
    expect(repository.setAssignees).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { bugId: "b1", userIds: [ANA.id, BEN.id], assignedBy: "actor-1" },
      }),
    );
    expect(journal.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "actor-1",
        action: "bug.assignees.update",
        entityType: "bug",
        entityId: "b1",
        outcome: "success",
        before: { assignees: [ANA.id] },
        after: { assignees: [ANA.id, BEN.id] },
      }),
    );
    expect(notifier.notifyAssigned).toHaveBeenCalledWith(
      [BEN.id],
      "Crash on save",
      "actor-1",
    );
  });

  it("notes the change in the bug timeline, by the administrator who made it", async () => {
    await assign([BEN.id, ANA.id]);

    expect(repository.createNote).toHaveBeenCalledTimes(1);
    expect(repository.createNote).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          bugId: "b1",
          body: "[Audit] Assigned to: Ana, Ben (was: Ana).",
          authorId: "actor-1",
          kind: "audit",
        },
      }),
    );
  });

  it("notes a removal even when no one is added", async () => {
    repository.findById.mockResolvedValue(
      new ResponseModel<Bug | null>("tx").withResponse(bugAssignedTo(ANA, CAM)),
    );

    await assign([CAM.id]);

    expect(noteBody()).toBe("[Audit] Assigned to: Cam (was: Ana, Cam).");
    expect(notifier.notifyAssigned).not.toHaveBeenCalled();
  });

  it("notes nothing when the list does not change", async () => {
    await assign([ANA.id]);

    expect(repository.createNote).not.toHaveBeenCalled();
  });

  it("clears the assignees without checking accounts nor notifying", async () => {
    const res = await assign([]);

    expect(noteBody()).toBe("[Audit] Assigned to: nobody (was: Ana).");
    expect(res.data).toEqual([]);
    expect(repository.queryUsersWithPermission).not.toHaveBeenCalled();
    expect(notifier.notifyAssigned).not.toHaveBeenCalled();
  });

  it("refuses an account that cannot update bugs, before any change", async () => {
    const res = await assign([ANA.id, "u-reader"]);

    expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(res.message).toBe(
      "Only enabled administrators who can update bugs can be assigned.",
    );
    expect(repository.setAssignees).not.toHaveBeenCalled();
    expect(notifier.notifyAssigned).not.toHaveBeenCalled();
  });

  it("answers the error of the account lookup", async () => {
    repository.queryUsersWithPermission.mockResolvedValue(
      new ResponseModel<BugUserRef[]>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      ),
    );

    const res = await assign([BEN.id]);

    expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect(repository.setAssignees).not.toHaveBeenCalled();
  });

  it("requires a bug id", async () => {
    const res = await assign([BEN.id], "");

    expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(repository.findById).not.toHaveBeenCalled();
  });

  it("answers 'not found' for an unknown bug", async () => {
    repository.findById.mockResolvedValue(
      new ResponseModel<Bug | null>("tx").withResponse(null),
    );

    const res = await assign([BEN.id]);

    expect(res.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    expect(repository.setAssignees).not.toHaveBeenCalled();
  });

  it("answers the error of the bug lookup", async () => {
    repository.findById.mockResolvedValue(
      new ResponseModel<Bug | null>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      ),
    );

    const res = await assign([BEN.id]);

    expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect(repository.setAssignees).not.toHaveBeenCalled();
  });

  it("journals a failed save and notifies no one", async () => {
    repository.setAssignees.mockResolvedValue(
      new ResponseModel<BugUserRef[]>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      ),
    );

    const res = await assign([BEN.id]);

    expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect(journal.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed" }),
    );
    expect(repository.createNote).not.toHaveBeenCalled();
    expect(notifier.notifyAssigned).not.toHaveBeenCalled();
  });

  it("keeps the saved assignment when the notification fails", async () => {
    notifier.notifyAssigned.mockRejectedValue(new Error("service down"));

    const res = await assign([ANA.id, CAM.id]);

    expect(res.errorCode).toBeUndefined();
    expect(res.data).toEqual([ANA, CAM]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Bug assignment notification failed: service down",
    );
  });

  it("keeps the saved assignment when the note fails", async () => {
    repository.createNote.mockResolvedValue(
      new ResponseModel<BugNote>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      ),
    );

    const res = await assign([BEN.id]);

    expect(res.errorCode).toBeUndefined();
    expect(res.data).toEqual([BEN]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Bug assignment note failed: Internal server error",
    );
    expect(notifier.notifyAssigned).toHaveBeenCalledWith(
      [BEN.id],
      "Crash on save",
      "actor-1",
    );
  });
});
