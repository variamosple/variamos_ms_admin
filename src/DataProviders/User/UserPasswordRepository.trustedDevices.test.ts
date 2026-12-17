import bcrypt from "bcrypt";
import type { Transaction } from "sequelize";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { PasswordUpdate } from "#src/Domain/User/Entity/PasswordUpdate.js";
import { BcryptPasswordHasher } from "#src/Infrastructure/Security/BcryptPasswordHasher.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "./User.js";
import { UserPasswordRepositoryImpl } from "./UserPasswordRepository.js";

/** A new password asks the sign-in code again on every browser (lot 6). */
describe("UserPasswordRepositoryImpl forgets the trusted browsers", () => {
  const repository = new UserPasswordRepositoryImpl(
    new BcryptPasswordHasher({ getCost: async () => 4 }),
  );
  // A new transaction for each test: restoreAllMocks restores the spies,
  // not the calls counted by these functions (EV-94)
  let transaction: Transaction;
  let query: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    transaction = {
      commit: vi.fn(),
      rollback: vi.fn(),
      LOCK: { UPDATE: "UPDATE" },
    } as unknown as Transaction;
    const hash = await bcrypt.hash("Old-password-1", 4);
    vi.spyOn(UserModel, "findOne").mockResolvedValue({
      id: "u1",
      password: hash,
      isEnabled: true,
      isDeleted: false,
    } as unknown as UserModel);
    vi.spyOn(UserModel, "update").mockResolvedValue([1]);
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation(((
      work?: (t: Transaction) => Promise<unknown>,
    ) => (work ? work(transaction) : Promise.resolve(transaction))) as never);
    query = vi.spyOn(VARIAMOS_ORM, "query");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const forgetCalls = () =>
    (query.mock.calls as [string, object][]).filter(([sql]) =>
      sql.includes("user_mfa_trusted_device"),
    );

  it("when the user changes the password", async () => {
    query.mockResolvedValue([[], 0] as never);
    const update = PasswordUpdate.builder()
      .setId("u1")
      .setCurrentPassword("Old-password-1")
      .setNewPassword("New-password-1")
      .setPasswordConfirmation("New-password-1")
      .build();

    const response = await repository.updateUserPassword(
      new RequestModel("passwordUpdate", update),
    );

    expect(response.errorCode).toBeUndefined();
    expect(forgetCalls()).toHaveLength(1);
    expect(forgetCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1" },
      transaction,
    });
  });

  it("when the password is reset with a link", async () => {
    query.mockImplementation((async (sql: string) =>
      sql.includes("password_reset_tokens")
        ? [{ userId: "u1" }]
        : [[], 0]) as never);

    const outcome = await repository.resetPasswordWithToken(
      "token-hash",
      "New-password-1",
    );

    expect(outcome).toBe("reset");
    expect(forgetCalls()).toHaveLength(1);
    expect(forgetCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1" },
      transaction,
    });
    expect(transaction.commit).toHaveBeenCalledOnce();
  });

  const closeCalls = () =>
    (query.mock.calls as [string, object][]).filter(([sql]) =>
      sql.includes('WHERE "user_id" = :userId AND "used_at" IS NULL'),
    );

  it("closes every open reset link when the user changes the password (AUTH-09)", async () => {
    query.mockResolvedValue([[], 0] as never);
    const update = PasswordUpdate.builder()
      .setId("u1")
      .setCurrentPassword("Old-password-1")
      .setNewPassword("New-password-1")
      .setPasswordConfirmation("New-password-1")
      .build();

    await repository.updateUserPassword(
      new RequestModel("passwordUpdate", update),
    );

    expect(closeCalls()).toHaveLength(1);
    expect(closeCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1" },
      transaction,
    });
  });

  it("closes the other reset links of the account after a reset (INF-16)", async () => {
    query.mockImplementation((async (sql: string) =>
      sql.includes("RETURNING") ? [{ userId: "u1" }] : [[], 0]) as never);

    await repository.resetPasswordWithToken("token-hash", "New-password-1");

    expect(closeCalls()).toHaveLength(1);
    expect(closeCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1" },
      transaction,
    });
  });

  it("leaves the links open when the reset is refused", async () => {
    query.mockImplementation((async (sql: string) =>
      sql.includes("RETURNING") ? [{ userId: "u1" }] : [[], 0]) as never);

    expect(
      await repository.resetPasswordWithToken("token-hash", "Old-password-1"),
    ).toBe("same_password");
    expect(closeCalls()).toHaveLength(0);
  });

  it("not when the current password is wrong", async () => {
    const update = PasswordUpdate.builder()
      .setId("u1")
      .setCurrentPassword("Wrong-password-1")
      .setNewPassword("New-password-1")
      .setPasswordConfirmation("New-password-1")
      .build();

    await repository.updateUserPassword(
      new RequestModel("passwordUpdate", update),
    );

    expect(forgetCalls()).toHaveLength(0);
    expect(closeCalls()).toHaveLength(0);
  });
  // A new password ends the sessions opened before it (EV-163, ADR-0139)
  const cutCalls = () =>
    (query.mock.calls as [string, object][]).filter(([sql]) =>
      sql.includes("user_session_cutoff"),
    );

  it("ends the sessions of the account when the user changes the password", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T09:00:00.750Z"));
    query.mockResolvedValue([[], 0] as never);
    const update = PasswordUpdate.builder()
      .setId("u1")
      .setCurrentPassword("Old-password-1")
      .setNewPassword("New-password-1")
      .setPasswordConfirmation("New-password-1")
      .build();

    try {
      await repository.updateUserPassword(
        new RequestModel("passwordUpdate", update),
      );
    } finally {
      vi.useRealTimers();
    }

    expect(cutCalls()).toHaveLength(1);
    expect(cutCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1", atSeconds: 1_796_893_200 },
      transaction,
    });
  });

  it("ends the sessions of the account after a reset", async () => {
    query.mockImplementation((async (sql: string) =>
      sql.includes("RETURNING") ? [{ userId: "u1" }] : [[], 0]) as never);

    await repository.resetPasswordWithToken("token-hash", "New-password-1");

    expect(cutCalls()).toHaveLength(1);
    expect(cutCalls()[0]?.[1]).toMatchObject({
      replacements: { userId: "u1" },
      transaction,
    });
  });
});
