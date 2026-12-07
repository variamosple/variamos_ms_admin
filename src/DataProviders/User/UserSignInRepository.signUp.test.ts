import { UniqueConstraintError } from "sequelize";
import { mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { UserRegistration } from "#src/Domain/User/Entity/UserRegistration.js";
import type { IPasswordHasher } from "#src/Domain/User/Service/IPasswordHasher.js";
import { UserModel } from "./User.js";
import { UserSignInRepositoryImpl } from "./UserSignInRepository.js";
import { byAddress } from "./userRows.js";

vi.mock("#src/common/logger.js");

/**
 * The sign-up answer is the same for a taken address and a free one (UX-33):
 * the password is hashed in both cases, so the response time does not tell
 * them apart either.
 */
describe("UserSignInRepositoryImpl.signUp with a taken address", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hashes the password before refusing the duplicate", async () => {
    const hasher = mock<IPasswordHasher>();
    hasher.hash.mockResolvedValue("hash");
    const findOne = vi
      .spyOn(UserModel, "findOne")
      .mockResolvedValue({ id: "1" } as never);
    const create = vi.spyOn(UserModel, "create");

    const response = await new UserSignInRepositoryImpl(hasher).signUp(
      new RequestModel("signUp", {
        name: "Ana",
        email: "ana@example.com",
        password: "a long enough password",
      } as UserRegistration),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
    // Any account with the address in any case, deleted ones included
    expect(findOne).toHaveBeenCalledWith(byAddress("ana@example.com"));
    expect(hasher.hash).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  // EV-146 lot 1: two sign-ups at once, the unique index refuses the second
  it("answers a taken address when the index refuses the account", async () => {
    const hasher = mock<IPasswordHasher>();
    hasher.hash.mockResolvedValue("hash");
    vi.spyOn(UserModel, "findOne").mockResolvedValue(null);
    vi.spyOn(UserModel, "create").mockRejectedValue(
      new UniqueConstraintError({}),
    );

    const response = await new UserSignInRepositoryImpl(hasher).signUp(
      new RequestModel("signUp", {
        name: "Ana",
        email: "ana@example.com",
        password: "a long enough password",
      } as UserRegistration),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
  });

  it("fails on any other error of the creation", async () => {
    const hasher = mock<IPasswordHasher>();
    hasher.hash.mockResolvedValue("hash");
    vi.spyOn(UserModel, "findOne").mockResolvedValue(null);
    vi.spyOn(UserModel, "create").mockRejectedValue(new Error("down"));

    const response = await new UserSignInRepositoryImpl(hasher).signUp(
      new RequestModel("signUp", {
        name: "Ana",
        email: "ana@example.com",
        password: "a long enough password",
      } as UserRegistration),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
  });
});
