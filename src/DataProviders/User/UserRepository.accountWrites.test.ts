import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { UserModel } from "./User.js";
import { UserRepositoryImpl } from "./UserRepository.js";

vi.mock("#src/common/logger.js");

const ID = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";

// Closing, opening or deleting an account that no row matches is not found:
// the use case journals a failure, never a success (EV-144 lot 1, AUTH-10)
describe("UserRepositoryImpl account writes", () => {
  const repository = new UserRepositoryImpl();
  const writes = [
    ["disableUser", { isEnabled: false }],
    ["enableUser", { isEnabled: true }],
    ["deleteUser", { isDeleted: true }],
  ] as const;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(writes)("%s writes %j on the account", async (operation, state) => {
    const update = vi.spyOn(UserModel, "update").mockResolvedValue([1]);

    const response = await repository[operation](
      new RequestModel<string>("tx-1", ID),
    );

    expect(response.errorCode).toBeUndefined();
    expect(update).toHaveBeenCalledWith(state, { where: { id: ID } });
  });

  it.each(writes)(
    "%s answers ENTITY_NOT_FOUND when no row changes",
    async (operation) => {
      vi.spyOn(UserModel, "update").mockResolvedValue([0]);

      const response = await repository[operation](
        new RequestModel<string>("tx-1", ID),
      );

      expect(response).toMatchObject({
        errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
        message: "This account does not exist.",
      });
    },
  );

  it.each(writes)(
    "%s refuses a request without an account id",
    async (operation) => {
      const update = vi.spyOn(UserModel, "update");

      const response = await repository[operation](
        new RequestModel<string>("tx-1", ""),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it.each(writes)(
    "%s answers SYSTEM_ERROR when the database fails",
    async (operation) => {
      vi.spyOn(UserModel, "update").mockRejectedValue(new Error("db down"));

      const response = await repository[operation](
        new RequestModel<string>("tx-1", ID),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    },
  );
});
