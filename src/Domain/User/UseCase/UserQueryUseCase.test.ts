import { type MockProxy, mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { User } from "#src/Domain/User/Entity/User.js";
import { UserFilter } from "#src/Domain/User/Entity/UserFilter.js";
import {
  type UserListItem,
  userListItemOf,
} from "#src/Domain/User/Entity/UserListItem.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import { UserQueryUseCase } from "./UserQueryUseCase.js";

describe("UserQueryUseCase", () => {
  let useCase: UserQueryUseCase;
  let mockUserRepository: MockProxy<IUserRepository>;

  beforeEach(() => {
    mockUserRepository = mock<IUserRepository>();
    useCase = new UserQueryUseCase(mockUserRepository);
  });

  const mockUser = User.builder()
    .setId("user-123")
    .setUser("testuser")
    .setName("Test User")
    .setEmail("test@e.com")
    .setIsEnabled(true)
    .setIsDeleted(false)
    .setCreatedAt(new Date())
    .build();

  describe("queryList", () => {
    it("should query users with filter", async () => {
      const mockFilter = new UserFilter({
        id: "1",
        user: "testuser",
      });
      const item = userListItemOf({
        id: "1",
        user: "testuser",
        name: "Test",
        email: "test@example.com",
        isEnabled: true,
        isDeleted: false,
      });
      const mockResponse = new ResponseModel<UserListItem[]>(
        "tx-1",
      ).withResponse([item]);
      mockUserRepository.queryUsers.mockResolvedValue(mockResponse);

      const req = new RequestModel<UserFilter>("tx-1", mockFilter);
      const res = await useCase.queryList(req);

      expect(res.data).toEqual([item]);
      expect(mockUserRepository.queryUsers).toHaveBeenCalledWith(req);
    });
  });

  describe("queryById", () => {
    it("should query user by id successfully", async () => {
      const mockResponse = new ResponseModel<User>("tx-1").withResponse(
        mockUser,
      );
      mockUserRepository.queryById.mockResolvedValue(mockResponse);

      const req = new RequestModel<string>("tx-1", "user-123");
      const res = await useCase.queryById(req);

      expect(res.data).toBe(mockUser);
      expect(mockUserRepository.queryById).toHaveBeenCalledWith(req);
    });
  });

  describe("sessionUser", () => {
    it("should find session user successfully", async () => {
      const mockResponse = new ResponseModel<User>("tx-1").withResponse(
        mockUser,
      );
      mockUserRepository.findSessionUser.mockResolvedValue(mockResponse);

      const req = new RequestModel<string>("tx-1", "session-token");
      const res = await useCase.sessionUser(req);

      expect(res.data).toBe(mockUser);
      expect(mockUserRepository.findSessionUser).toHaveBeenCalledWith(req);
    });

    it.each([
      [false, false, "Your account is disabled."],
      [true, true, "Your account is deleted."],
    ])(
      "refuses a closed account, as the repository did (EV-98)",
      async (isEnabled, isDeleted, message) => {
        mockUserRepository.findSessionUser.mockResolvedValue(
          new ResponseModel<User>("tx-1").withResponse(
            User.builder()
              .setId("user-123")
              .setIsEnabled(isEnabled)
              .setIsDeleted(isDeleted)
              .build(),
          ),
        );

        const res = await useCase.sessionUser(
          new RequestModel<string>("tx-1", "user-123"),
        );

        expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
        expect(res.message).toBe(message);
        expect(res.data).toBeUndefined();
      },
    );
  });

  describe("myAccount", () => {
    it("should return minimized user details successfully", async () => {
      const fullMockUser = User.builder()
        .setId("user-123")
        .setUser("testuser")
        .setName("Test User")
        .setEmail("test@e.com")
        .setIsEnabled(true)
        .setIsDeleted(false)
        .setRoles(["Guest"])
        .setPermissions(["users::read"])
        .setCountryCode("FR")
        .setCountryName("France")
        .setCreatedAt(new Date())
        .build();

      mockUserRepository.queryById.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(fullMockUser),
      );
      mockUserRepository.hasPassword.mockResolvedValue(true);

      const req = new RequestModel<string>("tx-1", "user-123");
      const res = await useCase.myAccount(req);

      expect(res.data?.id).toBe("user-123");
      expect(res.data).not.toHaveProperty("roles"); // minimized
      expect(res.data).not.toHaveProperty("permissions"); // minimized
      expect(res.data?.countryCode).toBe("FR");
      expect(res.data?.countryName).toBe("France");
      expect(res.data?.hasPassword).toBe(true);
      expect(mockUserRepository.hasPassword).toHaveBeenCalledWith("user-123");
    });

    it("says an account created through Google has no password (EV-162)", async () => {
      mockUserRepository.queryById.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(
          User.builder()
            .setId("user-g")
            .setUser("g")
            .setName("Google User")
            .setEmail("g@e.com")
            .setIsEnabled(true)
            .setIsDeleted(false)
            .setCreatedAt(new Date())
            .build(),
        ),
      );
      mockUserRepository.hasPassword.mockResolvedValue(false);

      const res = await useCase.myAccount(new RequestModel("tx-1", "user-g"));

      expect(res.data?.hasPassword).toBe(false);
    });

    it("passes the error of the reading on, without asking for the password", async () => {
      mockUserRepository.queryById.mockResolvedValue(
        new ResponseModel<User>("tx-1").withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Internal server error",
        ),
      );

      const res = await useCase.myAccount(new RequestModel("tx-1", "user-1"));

      expect(res.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(res.message).toBe("Internal server error");
      expect(res.data).toBeUndefined();
      expect(mockUserRepository.hasPassword).not.toHaveBeenCalled();
    });

    it("should return unchanged response if queryById returns response without data", async () => {
      mockUserRepository.queryById.mockResolvedValue(
        new ResponseModel<User>("tx-1").withResponse(null),
      );

      const req = new RequestModel<string>("tx-1", "user-123");
      const res = await useCase.myAccount(req);

      expect(res.data).toBeNull();
    });
  });
});
