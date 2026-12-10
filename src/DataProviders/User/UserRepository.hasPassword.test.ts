import { UserModel } from "./User.js";
import { UserRepositoryImpl } from "./UserRepository.js";

const ID = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";

// "My account" offers to change the password only to an account that has one
// (EV-162 lot 3); an account created through Google has none
describe("UserRepositoryImpl.hasPassword", () => {
  const repository = new UserRepositoryImpl();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads only the password of the account", async () => {
    const findOne = vi
      .spyOn(UserModel, "findOne")
      .mockResolvedValue({ password: "$2b$10$hash" } as UserModel);

    expect(await repository.hasPassword(ID)).toBe(true);
    expect(findOne).toHaveBeenCalledWith({
      where: { id: ID },
      attributes: ["password"],
    });
  });

  it.each([
    ["no password", { password: null }],
    ["an empty password", { password: "" }],
    ["no account", null],
  ])("answers false for %s", async (_case, row) => {
    vi.spyOn(UserModel, "findOne").mockResolvedValue(row as UserModel | null);

    expect(await repository.hasPassword(ID)).toBe(false);
  });
});
