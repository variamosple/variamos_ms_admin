import bcrypt from "bcrypt";
import { mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { Credentials } from "#src/Domain/User/Entity/Credentials.js";
import { AccountPasswordService } from "#src/Domain/User/Service/AccountPasswordService.js";
import type { IPasswordHasher } from "#src/Domain/User/Service/IPasswordHasher.js";
import { UserAuthUseCase } from "#src/Domain/User/UseCase/UserAuthUseCase.js";
import { BcryptPasswordHasher } from "#src/Infrastructure/Security/BcryptPasswordHasher.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "./User.js";
import { UserSignInRepositoryImpl } from "./UserSignInRepository.js";
import { byAddress } from "./userRows.js";

vi.mock("#src/common/logger.js");

// The sign-in as it runs: the use case decides, the repository reads and
// writes, bcrypt compares (EV-98)
const signInWith = (hasher: IPasswordHasher, logger = mock<ILogger>()) => {
  const repository = new UserSignInRepositoryImpl(hasher);
  const useCase = new UserAuthUseCase({
    userRepository: repository,
    roleRepository: { queryGuestRole: vi.fn() },
    guestSecrets: { secretHashOf: vi.fn(), keep: vi.fn(), markUsed: vi.fn() },
    logger,
    mailService: { sendExistingAccountMail: vi.fn() },
    config: { adminHomeUri: "" },
    accountPasswords: new AccountPasswordService(repository, hasher, logger),
  });
  return (password = "Password1!", email = "someone@example.com") =>
    useCase.signIn(
      new RequestModel<Credentials>("signIn", new Credentials(email, password)),
    );
};

describe("Sign-in account enumeration", () => {
  const signIn = signInWith(
    new BcryptPasswordHasher({ getCost: async () => 4 }),
  );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["an unknown account", null],
    [
      "a disabled account",
      { id: "u1", password: "$2b$04$hash", isEnabled: false, isDeleted: false },
    ],
    [
      "a deleted account",
      { id: "u1", password: "$2b$04$hash", isEnabled: true, isDeleted: true },
    ],
    [
      "an account without password",
      { id: "u1", password: null, isEnabled: true, isDeleted: false },
    ],
  ])(
    "compares a hash for %s, then refuses with the usual message",
    async (_label, dbUser) => {
      vi.spyOn(UserModel, "findOne").mockResolvedValue(
        dbUser as unknown as UserModel,
      );
      const compare = vi.spyOn(bcrypt, "compare");

      const response = await signIn();

      expect(compare).toHaveBeenCalledTimes(1);
      expect(compare.mock.calls[0]?.[1]).toMatch(/^\$2[aby]\$/);
      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(response.message).toBe("Incorrect username or password.");
    },
  );

  it("compares against the account hash for an active account", async () => {
    const hash = await bcrypt.hash("Other1!", 4);
    vi.spyOn(UserModel, "findOne").mockResolvedValue({
      id: "u1",
      password: hash,
      isEnabled: true,
      isDeleted: false,
    } as unknown as UserModel);
    const compare = vi.spyOn(bcrypt, "compare");

    const response = await signIn();

    expect(compare).toHaveBeenCalledWith("Password1!", hash);
    expect(response.message).toBe("Incorrect username or password.");
  });
});

describe("Sign-in hash upgrade (EV-46)", () => {
  let cost = 5;
  const hasher = new BcryptPasswordHasher({ getCost: async () => cost });
  const logger = mock<ILogger>();
  const signIn = signInWith(hasher, logger);
  const accountHashedAt = async (hashCost: number) => {
    const hash = await bcrypt.hash("Password1!", hashCost);
    vi.spyOn(UserModel, "findOne").mockResolvedValue({
      id: "u1",
      user: "someone",
      name: "Someone",
      email: "someone@example.com",
      password: hash,
      isEnabled: true,
      isDeleted: false,
    } as unknown as UserModel);
    return hash;
  };
  const savedFields = (update: ReturnType<typeof vi.spyOn>) =>
    update.mock.calls[0]?.[0] as { lastLogin?: Date; password?: string };

  beforeEach(() => {
    cost = 5;
    // Roles and permissions of the signed in user
    vi.spyOn(VARIAMOS_ORM, "query").mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["lower", 4],
    ["higher", 6],
  ])(
    "saves a hash at the current cost when the old one is %s",
    async (_label, hashCost) => {
      await accountHashedAt(hashCost);
      const update = vi
        .spyOn(UserModel, "update")
        .mockResolvedValue([1] as never);

      const response = await signIn();

      expect(response.errorCode).toBeUndefined();
      const saved = savedFields(update);
      expect(saved.lastLogin).toBeInstanceOf(Date);
      expect(bcrypt.getRounds(saved.password as string)).toBe(5);
      expect(await bcrypt.compare("Password1!", saved.password as string)).toBe(
        true,
      );
    },
  );

  it("keeps the hash made at the current cost", async () => {
    await accountHashedAt(5);
    const update = vi
      .spyOn(UserModel, "update")
      .mockResolvedValue([1] as never);

    const response = await signIn();

    expect(response.errorCode).toBeUndefined();
    expect(savedFields(update)).not.toHaveProperty("password");
  });

  it("signs in without a new hash when hashing again fails", async () => {
    await accountHashedAt(4);
    vi.spyOn(hasher, "hash").mockRejectedValue(new Error("hashing failed"));
    const update = vi
      .spyOn(UserModel, "update")
      .mockResolvedValue([1] as never);

    const response = await signIn();

    expect(response.errorCode).toBeUndefined();
    expect(savedFields(update)).not.toHaveProperty("password");
    expect(logger.err).toHaveBeenCalledWith(
      expect.stringContaining("Password rehash failed for user u1"),
    );
  });

  it("does not hash again after a wrong password", async () => {
    await accountHashedAt(4);
    const update = vi.spyOn(UserModel, "update");
    const hash = vi.spyOn(hasher, "hash");

    const response = await signIn("Wrong1!");

    expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(hash).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

// EV-146 lot 1 (AUTH-04): an address typed in capitals opens the account,
// instead of counting as a failure that may lock it
describe("Sign-in with an address typed in capitals", () => {
  const signIn = signInWith(
    new BcryptPasswordHasher({ getCost: async () => 4 }),
  );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("finds the account by its address in lower case and signs in", async () => {
    const hash = await bcrypt.hash("Password1!", 4);
    const findOne = vi.spyOn(UserModel, "findOne").mockResolvedValue({
      id: "u1",
      user: "someone",
      name: "Someone",
      email: "someone@example.com",
      password: hash,
      isEnabled: true,
      isDeleted: false,
    } as unknown as UserModel);
    vi.spyOn(UserModel, "update").mockResolvedValue([1] as never);
    // Roles and permissions of the signed in user
    vi.spyOn(VARIAMOS_ORM, "query").mockResolvedValue([] as never);

    const response = await signIn("Password1!", "  SomeOne@Example.COM ");

    expect(findOne).toHaveBeenCalledWith(byAddress("someone@example.com"));
    expect(response.errorCode).toBeUndefined();
    expect(response.data?.id).toBe("u1");
  });
});
