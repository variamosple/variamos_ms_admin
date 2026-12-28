import { mock } from "vitest-mock-extended";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ISecretCipher } from "#src/Domain/Core/Secret/ISecretCipher.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { ITrustedDeviceRepository } from "#src/Domain/Mfa/Repository/ITrustedDeviceRepository.js";
import type {
  IUserMfaRepository,
  UserMfaRecord,
} from "#src/Domain/Mfa/Repository/IUserMfaRepository.js";
import { MfaEmailCodes } from "#src/Domain/Mfa/Service/MfaEmailCodes.js";
import { MfaProofService } from "#src/Domain/Mfa/Service/MfaProofService.js";
import { PendingMfaSignIns } from "#src/Domain/Mfa/Service/PendingMfaSignIns.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { PasswordUpdate } from "#src/Domain/User/Entity/PasswordUpdate.js";
import type { IUserPasswordRepository } from "#src/Domain/User/IUserPasswordRepository.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";
import type { PasswordAccount } from "#src/Domain/User/IUserSignInRepository.js";
import { UserManagementUseCase } from "#src/Domain/User/UseCase/UserManagementUseCase.js";
import { UserPasswordUseCase } from "#src/Domain/User/UseCase/UserPasswordUseCase.js";
import { MfaSignInUseCase } from "./MfaSignInUseCase.js";
import { TrustedDeviceUseCase } from "./TrustedDeviceUseCase.js";

const ENABLED_MFA: UserMfaRecord = {
  userId: "user-1",
  secretEncrypted: "v1:secret",
  enabledAt: new Date("2026-01-01T00:00:00Z"),
  lastUsedStep: null,
};

function makeHarness(initialNow = Date.parse("2026-12-28T10:00:00Z")) {
  let now = initialNow;
  const cutoffs = new Map<string, number>();
  const trustedTokens = new Map<string, Set<string>>();

  const sessions: ISessionCutoffRepository = {
    cutAll: async (userId, atSeconds) => {
      const prev = cutoffs.get(userId);
      cutoffs.set(
        userId,
        prev === undefined ? atSeconds : Math.max(prev, atSeconds),
      );
    },
    cutoffOf: async (userId) => cutoffs.get(userId) ?? null,
  };

  const trustedRepo: ITrustedDeviceRepository = {
    add: async (userId, tokenHash) => {
      const set = trustedTokens.get(userId) ?? new Set<string>();
      set.add(tokenHash);
      trustedTokens.set(userId, set);
    },
    use: async (userId, tokenHash) =>
      trustedTokens.get(userId)?.has(tokenHash) ?? false,
    removeAll: async (userId) => {
      const count = trustedTokens.get(userId)?.size ?? 0;
      trustedTokens.delete(userId);
      return count;
    },
  };

  const configRepo = mock<Pick<IConfigurationRepository, "queryByKey">>();
  configRepo.queryByKey.mockResolvedValue(
    new ResponseModel("readTrustedDeviceDays", {
      data: { value: 30 } as never,
    }),
  );

  const logger = mock<ILogger>();
  const trustedDevices = new TrustedDeviceUseCase(
    trustedRepo,
    configRepo,
    logger,
  );
  const pending = new PendingMfaSignIns(() => now);
  const emailCodes = new MfaEmailCodes(() => now);
  const revokePendingMfa = (userId: string) => {
    pending.removeForUser(userId);
    emailCodes.withdraw(userId);
  };

  const mfaRepo = mock<IUserMfaRepository>();
  mfaRepo.findByUser.mockResolvedValue(ENABLED_MFA);
  const cipher = mock<ISecretCipher>();
  cipher.isAvailable.mockReturnValue(true);

  const mfaSignIn = new MfaSignInUseCase({
    mfaRepository: mfaRepo,
    mfaUseCase: { verifySecondFactor: async (_r, code) => code === "123456" },
    cipher,
    pending,
    trustedDevices,
    sessions,
    logger,
    now: () => now,
  });

  const proof = new MfaProofService({
    accounts: {
      findPasswordAccount: async () =>
        ({
          user: {
            id: "user-1",
            email: "user-1@example.test",
            isEnabled: true,
            isDeleted: false,
          },
          passwordHash: null,
        }) as unknown as PasswordAccount,
    },
    passwordCheck: { verifyPassword: async () => false },
    codes: emailCodes,
    mailService: { sendMfaEmailCodeMail: async () => "sent" },
    sessions,
    logger,
  });

  const passwords = mock<IUserPasswordRepository>();
  const userManagement = new UserManagementUseCase(
    {
      accounts: mock<IUserRepository>(),
      passwords,
      sessions,
      trustedDevices,
      revokePendingMfa,
    },
    { record: vi.fn().mockResolvedValue(undefined) },
    logger,
  );

  const userPassword = new UserPasswordUseCase({
    repositories: { accounts: mock<IUserRepository>(), passwords },
    mailService: mock<IMailService>(),
    config: {
      passwordResetExpiryInMs: 3_600_000,
      adminHomeUri: "https://admin.example.test",
    },
    journal: { record: vi.fn().mockResolvedValue(undefined) },
    logger,
    revokePendingMfa,
  });

  return {
    getNow: () => now,
    advanceMs: (delta: number) => {
      now += delta;
    },
    sessions,
    trustedDevices,
    pending,
    emailCodes,
    mfaSignIn,
    proof,
    passwords,
    userManagement,
    userPassword,
  };
}

describe("Session and MFA revocation", () => {
  it("forgets trusted devices and invalidates pending MFA sign-in and email codes on signOutEverywhere", async () => {
    const h = makeHarness();

    const trusted = await h.trustedDevices.trust("user-1");
    expect(trusted).not.toBeNull();
    expect(await h.trustedDevices.isTrusted("user-1", trusted?.token)).toBe(
      true,
    );

    const pendingToken = await h.mfaSignIn.begin("user-1");
    expect(pendingToken).not.toBeNull();
    expect(await h.mfaSignIn.hasPending(pendingToken as string)).toBe(true);

    const emailCode = h.emailCodes.issue("user-1", "disable");
    expect(await h.proof.check("user-1", "disable", { emailCode })).toBeNull();

    h.advanceMs(2_000);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(h.getNow());
    try {
      await h.userManagement.signOutEverywhere(
        new RequestModel("signOutEverywhere", "user-1", "user-1"),
      );
    } finally {
      vi.useRealTimers();
    }

    expect(await h.trustedDevices.isTrusted("user-1", trusted?.token)).toBe(
      false,
    );
    expect(await h.mfaSignIn.hasPending(pendingToken as string)).toBe(false);

    const completed = await h.mfaSignIn.complete(
      "signInMfa",
      pendingToken as string,
      "123456",
    );
    expect(completed.errorCode).toBe(DomainErrorCodes.UNAUTHORIZED_ACCESS);
    expect(await h.proof.check("user-1", "disable", { emailCode })).toBe(
      "wrong-code",
    );
  });

  it("refuses pending MFA sign-in and email codes created before a database session cutoff even without eager purge", async () => {
    const h = makeHarness();

    const pendingToken = await h.mfaSignIn.begin("user-1");
    const emailCode = h.emailCodes.issue("user-1", "enrollment");

    // Simulate a cutoff written in DB strictly after issuance (no in-memory purge)
    h.advanceMs(5_000);
    await h.sessions.cutAll("user-1", Math.floor(h.getNow() / 1000));

    expect(await h.mfaSignIn.hasPending(pendingToken as string)).toBe(false);
    const completed = await h.mfaSignIn.complete(
      "signInMfa",
      pendingToken as string,
      "123456",
    );
    expect(completed.errorCode).toBe(DomainErrorCodes.UNAUTHORIZED_ACCESS);
    expect(await h.proof.check("user-1", "enrollment", { emailCode })).toBe(
      "wrong-code",
    );
  });

  it("purges pending MFA sign-ins and email codes on password change and password reset", async () => {
    const h = makeHarness();

    // Password change
    const token1 = await h.mfaSignIn.begin("user-1");
    const code1 = h.emailCodes.issue("user-1", "disable");
    h.passwords.updateUserPassword.mockResolvedValue(
      new ResponseModel<void>("tx-1"),
    );

    const changeRes = await h.userManagement.updatePassword(
      new RequestModel(
        "tx-1",
        new PasswordUpdate(
          "user-1",
          "OldPass123!",
          "NewPass456!",
          "NewPass456!",
        ),
      ),
    );
    expect(changeRes.errorCode).toBeUndefined();
    expect(h.pending.find(token1 as string)).toBeNull();
    expect(h.emailCodes.verify("user-1", "disable", code1)).toBe(false);

    // Password reset
    const token2 = await h.mfaSignIn.begin("user-1");
    const code2 = h.emailCodes.issue("user-1", "enrollment");
    h.passwords.getPasswordResetToken.mockResolvedValue({
      userId: "user-1",
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      isUserActive: true,
    });
    h.passwords.resetPasswordWithToken.mockResolvedValue("reset");

    const resetRes = await h.userPassword.resetPassword(
      new RequestModel("tx-2", {
        token: "valid-reset-token",
        password: "ResetPass789!",
      }),
    );
    expect(resetRes.errorCode).toBeUndefined();
    expect(h.pending.find(token2 as string)).toBeNull();
    expect(h.emailCodes.verify("user-1", "enrollment", code2)).toBe(false);
  });
});
