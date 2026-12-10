import { type MockProxy, mock } from "vitest-mock-extended";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ISecretCipher } from "#src/Domain/Core/Secret/ISecretCipher.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { MailOutcome } from "#src/Domain/Mail/IMailService.js";
import { hashRecoveryCode } from "#src/Domain/Mfa/Entity/RecoveryCodes.js";
import {
  base32Decode,
  TOTP_PERIOD_SECONDS,
  totpCode,
  totpStep,
} from "#src/Domain/Mfa/Entity/Totp.js";
import type {
  IUserMfaRepository,
  UserMfaRecord,
} from "#src/Domain/Mfa/Repository/IUserMfaRepository.js";
import { MfaEmailCodes } from "#src/Domain/Mfa/Service/MfaEmailCodes.js";
import { MfaProofService } from "#src/Domain/Mfa/Service/MfaProofService.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import type { PasswordAccount } from "#src/Domain/User/IUserSignInRepository.js";
import { UserMfaUseCase } from "./UserMfaUseCase.js";

/** Behaves as the SQL repository does, in memory. */
class InMemoryUserMfaRepository implements IUserMfaRepository {
  public readonly factors = new Map<string, UserMfaRecord>();
  public readonly codes = new Map<string, { hash: string; used: boolean }[]>();

  public async findByUser(userId: string) {
    const record = this.factors.get(userId);
    return record ? { ...record } : null;
  }
  public async savePending(userId: string, secretEncrypted: string) {
    if (this.factors.get(userId)?.enabledAt) return false;
    this.factors.set(userId, {
      userId,
      secretEncrypted,
      enabledAt: null,
      lastUsedStep: null,
    });
    return true;
  }
  public async enable(userId: string, step: number, codeHashes: string[]) {
    const record = this.factors.get(userId);
    if (!record || record.enabledAt) return false;
    record.enabledAt = new Date();
    record.lastUsedStep = step;
    this.codes.set(
      userId,
      codeHashes.map((hash) => ({ hash, used: false })),
    );
    return true;
  }
  public async recordStep(userId: string, step: number) {
    const record = this.factors.get(userId);
    if (!record || (record.lastUsedStep ?? -1) >= step) return false;
    record.lastUsedStep = step;
    return true;
  }
  public async useRecoveryCode(userId: string, codeHash: string) {
    const code = this.codes
      .get(userId)
      ?.find((c) => c.hash === codeHash && !c.used);
    if (!code) return false;
    code.used = true;
    return true;
  }
  public async countUnusedRecoveryCodes(userId: string) {
    return (this.codes.get(userId) ?? []).filter((c) => !c.used).length;
  }
  public async remove(userId: string) {
    this.factors.delete(userId);
    this.codes.delete(userId);
  }
}

/** Bound to the user like the real cipher, without the cryptography. */
const fakeCipher = (available = true): ISecretCipher => ({
  isAvailable: () => available,
  encrypt: (plain, context) => `v1:${context}:${plain.toString("hex")}`,
  decrypt: (stored, context) => {
    const [, owner, hex] = stored.split(":");
    if (owner !== context) throw new Error("Bound to another account.");
    return Buffer.from(hex ?? "", "hex");
  },
});

const RIGHT_PASSWORD = "Right-pass-1";
const PASSWORD = { password: RIGHT_PASSWORD };
const USER = "user-1";
const GOOGLE_USER = "user-google";

/** An open account, with a password or (a Google account) without one. */
const accountOf = (id: string, passwordHash: string | null) =>
  ({
    user: {
      id,
      email: `${id}@example.test`,
      isEnabled: true,
      isDeleted: false,
    },
    passwordHash,
  }) as unknown as PasswordAccount;

describe("UserMfaUseCase", () => {
  let now: number;
  let repository: InMemoryUserMfaRepository;
  let sessions: MockProxy<ISessionCutoffRepository>;
  let useCase: UserMfaUseCase;
  let proof: MfaProofService;
  let codes: MfaEmailCodes;
  const mailService = {
    sendMfaEmailCodeMail: vi.fn(
      async (
        _to: string,
        _code: string,
        _step: string,
        _validForMs: number,
      ): Promise<MailOutcome> => "sent",
    ),
  };
  const passwordCheck = {
    verifyPassword: async (_userId: string, password: string) =>
      password === RIGHT_PASSWORD,
  };
  const accounts = {
    findPasswordAccount: async (by: { email: string } | { id: string }) => {
      if (!("id" in by)) return null;
      if (by.id === GOOGLE_USER) return accountOf(by.id, null);
      return accountOf(by.id, "$2b$hash");
    },
  };

  beforeEach(() => {
    now = 1_800_000_000_000;
    mailService.sendMfaEmailCodeMail.mockClear();
    repository = new InMemoryUserMfaRepository();
    sessions = mock<ISessionCutoffRepository>();
    codes = new MfaEmailCodes(() => now);
    proof = new MfaProofService({
      accounts,
      passwordCheck,
      codes,
      mailService,
      logger: mock<ILogger>(),
    });
    useCase = new UserMfaUseCase({
      mfaRepository: repository,
      proof,
      cipher: fakeCipher(),
      sessions,
      logger: mock<ILogger>(),
      now: () => now,
    });
  });

  const nextStep = () => {
    now += TOTP_PERIOD_SECONDS * 1000;
  };

  /** Enrolls the user; returns the secret and the recovery codes. */
  const enroll = async () => {
    const started = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      PASSWORD,
    );
    const secret = base32Decode(started.data?.secret ?? "");
    const confirmed = await useCase.confirmEnrollment(
      "t",
      USER,
      totpCode(secret, totpStep(now)),
    );
    return { secret, recoveryCodes: confirmed.data?.recoveryCodes ?? [] };
  };

  it("reports a user without second factor", async () => {
    expect((await useCase.status("t", USER)).data).toEqual({
      available: true,
      enabled: false,
      recoveryCodesRemaining: 0,
      proof: "password",
    });
  });

  it("turns the factor on with the first right code", async () => {
    const started = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      PASSWORD,
    );
    expect(started.errorCode).toBeUndefined();
    expect(started.data?.otpauthUri).toMatch(
      /^otpauth:\/\/totp\/VariaMos:ana%40example\.test\?secret=[A-Z2-7]{32}&issuer=VariaMos/,
    );
    expect((await useCase.status("t", USER)).data?.enabled).toBe(false);

    const secret = base32Decode(started.data?.secret ?? "");
    const confirmed = await useCase.confirmEnrollment(
      "t",
      USER,
      totpCode(secret, totpStep(now)),
    );

    expect(confirmed.data?.recoveryCodes).toHaveLength(10);
    expect((await useCase.status("t", USER)).data).toEqual({
      available: true,
      enabled: true,
      recoveryCodesRemaining: 10,
      proof: "password",
    });
  });

  it("stores the secret through the cipher and the recovery codes hashed", async () => {
    const { secret, recoveryCodes } = await enroll();
    const record = repository.factors.get(USER);

    expect(record?.secretEncrypted).toMatch(/^v1:/);
    expect(record?.secretEncrypted).not.toContain(secret.toString("base64"));
    expect(record?.secretEncrypted).toBe(
      `v1:${USER}:${secret.toString("hex")}`,
    );
    expect(repository.codes.get(USER)?.map((c) => c.hash)).toEqual(
      recoveryCodes.map(hashRecoveryCode),
    );
  });

  it("refuses to start with a wrong password", async () => {
    const started = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      { password: "wrong" },
    );

    expect(started.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(repository.factors.size).toBe(0);
  });

  it("refuses a wrong first code and keeps the enrollment pending", async () => {
    await useCase.startEnrollment("t", USER, "ana@example.test", PASSWORD);

    const confirmed = await useCase.confirmEnrollment("t", USER, "000000");

    expect(confirmed.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(confirmed.message).toBe("The code is incorrect.");
    expect((await useCase.status("t", USER)).data?.enabled).toBe(false);
  });

  it("refuses to confirm without an enrollment in progress", async () => {
    expect(
      (await useCase.confirmEnrollment("t", USER, "123456")).errorCode,
    ).toBe(DomainErrorCodes.INVALID_INPUT);
  });

  it("refuses a second enrollment while the factor is on", async () => {
    await enroll();

    const again = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      PASSWORD,
    );

    expect(again.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
  });

  // The factor turned on between the read and the save: no secret is shown
  // that would not be the one stored
  it("gives no secret when the factor turned on meanwhile", async () => {
    await enroll();
    const stored = repository.factors.get(USER)?.secretEncrypted;
    vi.spyOn(repository, "findByUser").mockResolvedValueOnce(null);

    const again = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      PASSWORD,
    );

    expect(again.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
    expect(again.data).toBeUndefined();
    expect(repository.factors.get(USER)?.secretEncrypted).toBe(stored);
  });

  it("gives the recovery codes once when two confirmations race", async () => {
    const started = await useCase.startEnrollment(
      "t",
      USER,
      "ana@example.test",
      PASSWORD,
    );
    const code = totpCode(
      base32Decode(started.data?.secret ?? ""),
      totpStep(now),
    );

    const results = await Promise.all([
      useCase.confirmEnrollment("t", USER, code),
      useCase.confirmEnrollment("t", USER, code),
    ]);

    const given = results.filter((r) => r.data?.recoveryCodes);
    expect(given).toHaveLength(1);
    expect(results.map((r) => r.errorCode)).toContain(
      DomainErrorCodes.INVALID_INPUT,
    );
    // The codes shown are the ones that work
    expect(repository.codes.get(USER)?.map((c) => c.hash)).toEqual(
      given[0]?.data?.recoveryCodes.map(hashRecoveryCode),
    );
  });

  it("turns the factor off with the password and a new code", async () => {
    const { secret } = await enroll();
    nextStep();

    const disabled = await useCase.disable(
      "t",
      USER,
      PASSWORD,
      totpCode(secret, totpStep(now)),
    );

    expect(disabled.errorCode).toBeUndefined();
    expect((await useCase.status("t", USER)).data?.enabled).toBe(false);
    expect(repository.codes.has(USER)).toBe(false);
    // Its sessions end with it (EV-163): at the time of the use case
    expect(sessions.cutAll).toHaveBeenCalledWith(USER, Math.floor(now / 1000));
  });

  it("keeps the factor when the sessions cannot be cut", async () => {
    const { secret } = await enroll();
    nextStep();
    sessions.cutAll.mockRejectedValue(new Error("database down"));

    const disabled = await useCase.disable(
      "t",
      USER,
      PASSWORD,
      totpCode(secret, totpStep(now)),
    );

    expect(disabled.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect((await useCase.status("t", USER)).data?.enabled).toBe(true);
  });

  it("refuses the code already used to turn the factor on", async () => {
    const { secret } = await enroll();

    const disabled = await useCase.disable(
      "t",
      USER,
      PASSWORD,
      totpCode(secret, totpStep(now)),
    );

    expect(disabled.message).toBe("The code is incorrect.");
    expect((await useCase.status("t", USER)).data?.enabled).toBe(true);
  });

  it("accepts a recovery code once", async () => {
    const { secret, recoveryCodes } = await enroll();
    const code = recoveryCodes[0] as string;

    expect(
      await useCase.verifySecondFactor(
        repository.factors.get(USER) as UserMfaRecord,
        code.toUpperCase(),
      ),
    ).toBe(true);
    expect(
      await useCase.verifySecondFactor(
        repository.factors.get(USER) as UserMfaRecord,
        code,
      ),
    ).toBe(false);
    expect((await useCase.status("t", USER)).data?.recoveryCodesRemaining).toBe(
      9,
    );
    expect(secret).toBeDefined();
  });

  it("turns the factor off with a recovery code", async () => {
    const { recoveryCodes } = await enroll();

    const disabled = await useCase.disable(
      "t",
      USER,
      PASSWORD,
      recoveryCodes[3] as string,
    );

    expect(disabled.errorCode).toBeUndefined();
  });

  it("refuses to turn the factor off with a wrong password or code", async () => {
    const { secret } = await enroll();
    nextStep();

    expect(
      (
        await useCase.disable(
          "t",
          USER,
          { password: "wrong" },
          totpCode(secret, totpStep(now)),
        )
      ).message,
    ).toBe("The password is incorrect.");
    expect((await useCase.disable("t", USER, PASSWORD, "000000")).message).toBe(
      "The code is incorrect.",
    );
    expect((await useCase.status("t", USER)).data?.enabled).toBe(true);
    expect(sessions.cutAll).not.toHaveBeenCalled();
  });

  it("does not decrypt a secret copied to another account", async () => {
    await enroll();
    const record = repository.factors.get(USER) as UserMfaRecord;
    repository.factors.set("user-2", { ...record, userId: "user-2" });

    await expect(
      useCase.verifySecondFactor(
        repository.factors.get("user-2") as UserMfaRecord,
        "123456",
      ),
    ).rejects.toThrow();
  });

  it("is unavailable without an encryption key", async () => {
    const withoutKey = new UserMfaUseCase({
      mfaRepository: repository,
      proof,
      cipher: fakeCipher(false),
      sessions,
      logger: mock<ILogger>(),
    });

    expect((await withoutKey.status("t", USER)).data?.available).toBe(false);
    expect(
      (await withoutKey.startEnrollment("t", USER, "a@example.test", PASSWORD))
        .errorCode,
    ).toBe(DomainErrorCodes.UNAVAILABLE);
    expect(repository.factors.size).toBe(0);
  });

  it("answers a system error without details when storage fails", async () => {
    vi.spyOn(repository, "findByUser").mockRejectedValue(
      new Error("connection lost"),
    );

    const status = await useCase.status("t", USER);

    expect(status.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
    expect(status.message).toBe("Internal server error");
  });

  describe("an account without a password (AUTH-06)", () => {
    /** The code of the last mail sent. */
    const mailedCode = () =>
      mailService.sendMfaEmailCodeMail.mock.calls.at(-1)?.[1] as string;

    const sendCode = (purpose: "enrollment" | "disable") =>
      useCase.sendEmailCode("t", GOOGLE_USER, purpose);

    const enrollByMail = async () => {
      await sendCode("enrollment");
      const started = await useCase.startEnrollment(
        "t",
        GOOGLE_USER,
        "g@example.test",
        { emailCode: mailedCode() },
      );
      const secret = base32Decode(started.data?.secret ?? "");
      await useCase.confirmEnrollment(
        "t",
        GOOGLE_USER,
        totpCode(secret, totpStep(now)),
      );
      return secret;
    };

    it("says the proof is a mailed code", async () => {
      expect((await useCase.status("t", GOOGLE_USER)).data?.proof).toBe(
        "email",
      );
    });

    it("mails an eight-digit code to the address of the account", async () => {
      const sent = await sendCode("enrollment");

      expect(sent.data).toEqual({
        sentTo: `${GOOGLE_USER}@example.test`,
        validForSeconds: 600,
      });
      expect(mailService.sendMfaEmailCodeMail).toHaveBeenCalledWith(
        `${GOOGLE_USER}@example.test`,
        expect.stringMatching(/^\d{8}$/),
        "enrollment",
        600_000,
      );
    });

    it("turns the factor on with the mailed code, which then stops working", async () => {
      await sendCode("enrollment");
      const code = mailedCode();

      const started = await useCase.startEnrollment(
        "t",
        GOOGLE_USER,
        "g@example.test",
        { emailCode: code },
      );

      expect(started.errorCode).toBeUndefined();
      expect(codes.verify(GOOGLE_USER, "enrollment", code)).toBe(false);
    });

    it("explains that a password cannot be the proof", async () => {
      const started = await useCase.startEnrollment(
        "t",
        GOOGLE_USER,
        "g@example.test",
        { password: "anything" },
      );

      expect(started.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(started.message).toBe(
        "This account has no password: ask for a code by email instead.",
      );
      expect(repository.factors.size).toBe(0);
    });

    it("refuses a wrong, expired or other-step code", async () => {
      await sendCode("enrollment");
      const code = mailedCode();
      const start = (emailCode: string) =>
        useCase.startEnrollment("t", GOOGLE_USER, "g@example.test", {
          emailCode,
        });

      expect((await start("00000000")).message).toBe(
        "The email code is incorrect or expired.",
      );
      expect(
        (await useCase.disable("t", GOOGLE_USER, { emailCode: code }, "1"))
          .message,
      ).toBe("The email code is incorrect or expired.");
      now += 10 * 60 * 1000;
      expect((await start(code)).errorCode).toBe(
        DomainErrorCodes.INVALID_INPUT,
      );
      expect(repository.factors.size).toBe(0);
    });

    it("turns the factor off with a new mailed code and a code from the app", async () => {
      const secret = await enrollByMail();
      nextStep();
      await sendCode("disable");
      const emailCode = mailedCode();

      // A wrong code from the app does not cost the mailed code
      expect(
        (await useCase.disable("t", GOOGLE_USER, { emailCode }, "000000"))
          .message,
      ).toBe("The code is incorrect.");
      const disabled = await useCase.disable(
        "t",
        GOOGLE_USER,
        { emailCode },
        totpCode(secret, totpStep(now)),
      );

      expect(disabled.errorCode).toBeUndefined();
      expect((await useCase.status("t", GOOGLE_USER)).data?.enabled).toBe(
        false,
      );
      expect(codes.verify(GOOGLE_USER, "disable", emailCode)).toBe(false);
    });

    it("does not accept the enrollment code to turn the factor off", async () => {
      const secret = await enrollByMail();
      await sendCode("enrollment");
      nextStep();

      expect(
        (
          await useCase.disable(
            "t",
            GOOGLE_USER,
            { emailCode: mailedCode() },
            totpCode(secret, totpStep(now)),
          )
        ).message,
      ).toBe("The email code is incorrect or expired.");
    });

    it("sends nothing when the step has nothing to do", async () => {
      expect((await sendCode("disable")).message).toBe(
        "Two-factor authentication is not on.",
      );
      await enrollByMail();
      mailService.sendMfaEmailCodeMail.mockClear();

      expect((await sendCode("enrollment")).errorCode).toBe(
        DomainErrorCodes.DUPLICATE_ENTITY,
      );
      expect(mailService.sendMfaEmailCodeMail).not.toHaveBeenCalled();
    });

    it("drops the code when the mail is lost", async () => {
      mailService.sendMfaEmailCodeMail.mockResolvedValueOnce("abandoned");

      const sent = await sendCode("enrollment");

      expect(sent.errorCode).toBe(DomainErrorCodes.UNAVAILABLE);
      expect(codes.verify(GOOGLE_USER, "enrollment", mailedCode())).toBe(false);
    });
  });

  it("keeps the password as the proof of an account that has one", async () => {
    const sent = await useCase.sendEmailCode("t", USER, "enrollment");

    expect(sent.message).toBe("This account confirms with its password.");
    expect(mailService.sendMfaEmailCodeMail).not.toHaveBeenCalled();
    expect(
      (
        await useCase.startEnrollment("t", USER, "ana@example.test", {
          emailCode: "12345678",
        })
      ).message,
    ).toBe("This account confirms with its password.");
  });
});
