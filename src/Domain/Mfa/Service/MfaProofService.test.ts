import { mock } from "vitest-mock-extended";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { PasswordAccount } from "#src/Domain/User/IUserSignInRepository.js";
import { MfaEmailCodes } from "./MfaEmailCodes.js";
import { MfaProofService } from "./MfaProofService.js";

const account = (
  passwordHash: string | null,
  state = { isEnabled: true, isDeleted: false },
) =>
  ({
    user: { id: "user-1", email: "user-1@example.test", ...state },
    passwordHash,
  }) as unknown as PasswordAccount;

describe("MfaProofService", () => {
  const findPasswordAccount =
    vi.fn<
      (
        by: { email: string } | { id: string },
      ) => Promise<PasswordAccount | null>
    >();
  const verifyPassword = vi.fn(async () => true);
  const sendMfaEmailCodeMail = vi.fn(async () => "sent" as const);
  const service = () =>
    new MfaProofService({
      accounts: { findPasswordAccount },
      passwordCheck: { verifyPassword },
      codes: new MfaEmailCodes(),
      mailService: { sendMfaEmailCodeMail },
      logger: mock<ILogger>(),
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the proof from the account, by its id", async () => {
    findPasswordAccount.mockResolvedValueOnce(account("$2b$hash"));
    expect(await service().kindOf("user-1")).toBe("password");
    findPasswordAccount.mockResolvedValueOnce(account(null));
    expect(await service().kindOf("user-1")).toBe("email");

    expect(findPasswordAccount).toHaveBeenCalledWith({ id: "user-1" });
  });

  it.each([
    ["unknown", null],
    ["disabled", account(null, { isEnabled: false, isDeleted: false })],
    ["deleted", account(null, { isEnabled: true, isDeleted: true })],
  ])(
    "gives an %s account no proof and mails it nothing",
    async (_label, found) => {
      findPasswordAccount.mockResolvedValue(found);

      expect(await service().kindOf("user-1")).toBeNull();
      expect(await service().sendCode("user-1", "enrollment")).toEqual({
        sent: false,
        reason: "closed",
      });
      expect(
        await service().check("user-1", "enrollment", { password: "x" }),
      ).toBe("closed");
      expect(sendMfaEmailCodeMail).not.toHaveBeenCalled();
      expect(verifyPassword).not.toHaveBeenCalled();
    },
  );

  it("checks the password of an account that has one", async () => {
    findPasswordAccount.mockResolvedValue(account("$2b$hash"));
    verifyPassword.mockResolvedValueOnce(false);

    expect(
      await service().check("user-1", "disable", { password: "wrong" }),
    ).toBe("wrong-password");
    expect(
      await service().check("user-1", "disable", { password: "right" }),
    ).toBeNull();
    expect(verifyPassword).toHaveBeenLastCalledWith("user-1", "right");
  });
});
