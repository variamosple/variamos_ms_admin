import { type MockProxy, mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { PasswordUpdate } from "#src/Domain/User/Entity/PasswordUpdate.js";
import { PersonalInformationUpdate } from "#src/Domain/User/Entity/PersonalInformationUpdate.js";
import type { IUserPasswordRepository } from "#src/Domain/User/IUserPasswordRepository.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import type { IUserSignInRepository } from "#src/Domain/User/IUserSignInRepository.js";
import { UserManagementUseCase } from "./UserManagementUseCase.js";

// The activity journal is checked by its own tests (T-24)
const activityJournal = { record: vi.fn().mockResolvedValue(undefined) };

describe("UserManagementUseCase", () => {
  let useCase: UserManagementUseCase;
  let logger: MockProxy<ILogger>;
  let mockUserRepository: MockProxy<
    IUserRepository & IUserSignInRepository & IUserPasswordRepository
  >;
  let sessions: MockProxy<ISessionCutoffRepository>;

  beforeEach(() => {
    logger = mock<ILogger>();
    sessions = mock<ISessionCutoffRepository>();
    mockUserRepository = mock<
      IUserRepository & IUserSignInRepository & IUserPasswordRepository
    >();
    useCase = new UserManagementUseCase(
      {
        accounts: mockUserRepository,
        passwords: mockUserRepository,
        sessions,
      },
      activityJournal,
      logger,
    );
  });

  describe("enable", () => {
    it("should enable user successfully", async () => {
      mockUserRepository.enableUser.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );
      const req = new RequestModel("tx-1", "user-123");
      const res = await useCase.enable(req);
      expect(res.errorCode).toBeUndefined();
      expect(mockUserRepository.enableUser).toHaveBeenCalledWith(req);
    });
  });

  describe("disable", () => {
    it("should disable user successfully", async () => {
      mockUserRepository.disableUser.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );
      const req = new RequestModel("tx-1", "user-123");
      const res = await useCase.disable(req);
      expect(res.errorCode).toBeUndefined();
      expect(mockUserRepository.disableUser).toHaveBeenCalledWith(req);
    });
  });

  describe("delete", () => {
    it("should delete user successfully", async () => {
      mockUserRepository.deleteUser.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );
      const req = new RequestModel("tx-1", "user-123");
      const res = await useCase.delete(req);
      expect(res.errorCode).toBeUndefined();
      expect(mockUserRepository.deleteUser).toHaveBeenCalledWith(req);
    });
  });

  // A closed account and its owner's request end its sessions (EV-163)
  describe("ends the sessions of the account", () => {
    const at = new Date("2026-12-10T09:00:00.750Z");

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
      mockUserRepository.disableUser.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );
      mockUserRepository.deleteUser.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      [
        "disabled",
        (u: UserManagementUseCase, r: RequestModel<string>) => u.disable(r),
      ],
      [
        "deleted",
        (u: UserManagementUseCase, r: RequestModel<string>) => u.delete(r),
      ],
    ])("before the account is %s", async (_label, act) => {
      const order: string[] = [];
      sessions.cutAll.mockImplementation(async () => {
        order.push("cut");
      });
      mockUserRepository.disableUser.mockImplementation(async () => {
        order.push("closed");
        return new ResponseModel<void>("tx-1");
      });
      mockUserRepository.deleteUser.mockImplementation(async () => {
        order.push("closed");
        return new ResponseModel<void>("tx-1");
      });

      const res = await act(useCase, new RequestModel("tx-1", "user-123"));

      expect(res.errorCode).toBeUndefined();
      expect(sessions.cutAll).toHaveBeenCalledWith(
        "user-123",
        Math.floor(at.getTime() / 1000),
      );
      expect(order).toEqual(["cut", "closed"]);
    });

    it("leaves the account open when the cut fails", async () => {
      sessions.cutAll.mockRejectedValue(new Error("database down"));

      await expect(
        useCase.disable(new RequestModel("tx-1", "user-123")),
      ).rejects.toThrow("database down");
      expect(mockUserRepository.disableUser).not.toHaveBeenCalled();
    });

    it("cuts nothing without an account id", async () => {
      await useCase.disable(new RequestModel<string>("tx-1"));

      expect(sessions.cutAll).not.toHaveBeenCalled();
    });

    it("signs its owner out everywhere, and records it", async () => {
      const res = await useCase.signOutEverywhere(
        new RequestModel("signOutEverywhere", "user-123", "user-123"),
      );

      expect(res.errorCode).toBeUndefined();
      expect(sessions.cutAll).toHaveBeenCalledWith(
        "user-123",
        Math.floor(at.getTime() / 1000),
      );
      expect(activityJournal.record).toHaveBeenLastCalledWith(
        expect.objectContaining({
          actorId: "user-123",
          action: "user.sessions.end",
          entityType: "user",
          entityId: "user-123",
          outcome: "success",
        }),
      );
    });
  });

  describe("updateProfile", () => {
    it("should update personal info successfully", async () => {
      const updateData = new PersonalInformationUpdate("user-123", "FR");
      mockUserRepository.updatePersonalInformation.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel("tx-1", updateData);
      const res = await useCase.updateProfile(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockUserRepository.updatePersonalInformation).toHaveBeenCalledWith(
        req,
      );
    });
  });

  describe("updatePassword", () => {
    it("should update password successfully when inputs are valid", async () => {
      const mockUpdate = new PasswordUpdate(
        "user-123",
        "OldPass123!",
        "NewPass123!",
        "NewPass123!",
      );
      mockUserRepository.updateUserPassword.mockResolvedValue(
        new ResponseModel<void>("tx-1"),
      );

      const req = new RequestModel<PasswordUpdate>("tx-1", mockUpdate);
      const res = await useCase.updatePassword(req);

      expect(res.errorCode).toBeUndefined();
      expect(mockUserRepository.updateUserPassword).toHaveBeenCalledWith(req);
    });

    it("should fail to update password if missing fields", async () => {
      const mockUpdate = new PasswordUpdate(
        "user-123",
        "",
        "NewPass123!",
        "NewPass123!",
      );

      const req = new RequestModel<PasswordUpdate>("tx-1", mockUpdate);
      const res = await useCase.updatePassword(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockUserRepository.updateUserPassword).not.toHaveBeenCalled();
    });

    it("should fail to update password if confirmation doesn't match", async () => {
      const mockUpdate = new PasswordUpdate(
        "user-123",
        "OldPass123!",
        "NewPass123!",
        "DifferentPass123!",
      );

      const req = new RequestModel<PasswordUpdate>("tx-1", mockUpdate);
      const res = await useCase.updatePassword(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe(
        "New password and password confirmation do not match.",
      );
    });

    it("refuses a new password that is the current one, as a reset does (AUTH-09)", async () => {
      const mockUpdate = new PasswordUpdate(
        "user-123",
        "SamePass123!",
        "SamePass123!",
        "SamePass123!",
      );

      const res = await useCase.updatePassword(
        new RequestModel<PasswordUpdate>("tx-1", mockUpdate),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe(
        "New password cannot be the same as the old password.",
      );
      expect(mockUserRepository.updateUserPassword).not.toHaveBeenCalled();
    });

    it("should fail to update password if new password is too simple", async () => {
      const mockUpdate = new PasswordUpdate(
        "user-123",
        "OldPass123!",
        "simple",
        "simple",
      );

      const req = new RequestModel<PasswordUpdate>("tx-1", mockUpdate);
      const res = await useCase.updatePassword(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });
});
