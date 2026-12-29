import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ISecretCipher } from "#src/Domain/Core/Secret/ISecretCipher.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
} from "#src/Domain/Mfa/Entity/RecoveryCodes.js";
import {
  base32Encode,
  generateTotpSecret,
  otpauthUri,
  verifyTotp,
} from "#src/Domain/Mfa/Entity/Totp.js";
import type {
  IUserMfaRepository,
  UserMfaRecord,
} from "#src/Domain/Mfa/Repository/IUserMfaRepository.js";
import type { MfaEmailCodePurpose } from "#src/Domain/Mfa/Service/MfaEmailCodes.js";
import type {
  MfaProof,
  MfaProofKind,
  MfaProofRefusal,
  MfaProofService,
} from "#src/Domain/Mfa/Service/MfaProofService.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { epochSecondsOf } from "#src/Domain/Session/SessionLimits.js";

const MFA_ISSUER = "VariaMos";

export interface MfaStatus {
  /** False while no encryption key is configured. */
  available: boolean;
  enabled: boolean;
  recoveryCodesRemaining: number;
  /** What the account gives to turn it on or off (AUTH-06). */
  proof: MfaProofKind;
}

/** A code mailed to an account without a password. */
export interface MfaEmailCodeSent {
  /** The address of the account, to be shown masked. */
  sentTo: string;
  validForSeconds: number;
}

const PROOF_REFUSALS: Readonly<Record<MfaProofRefusal, string>> = {
  "wrong-password": "The password is incorrect.",
  "no-password":
    "This account has no password: ask for a code by email instead.",
  "wrong-code": "The email code is incorrect or expired.",
  "has-password": "This account confirms with its password.",
  closed: "This account cannot change its two-factor authentication.",
};

export interface MfaEnrollment {
  otpauthUri: string;
  /** The same secret in base32, for apps that cannot scan a QR code. */
  secret: string;
}

export interface MfaRecoveryCodes {
  recoveryCodes: string[];
}

/** What the second factor of an account reads and writes. */
export interface UserMfaUseCaseDependencies {
  mfaRepository: IUserMfaRepository;
  proof: Pick<MfaProofService, "kindOf" | "sendCode" | "check" | "settle">;
  cipher: ISecretCipher;
  /**
   * Ends the sessions of the account when its owner turns the factor off
   * (EV-163); the browser that did it gets a new token from its route.
   */
  sessions: Pick<ISessionCutoffRepository, "cutAll">;
  revokePendingMfa?: (userId: string) => void;
  logger: ILogger;
  now?: () => number;
}

/**
 * Two-factor authentication of one's own account (SPC-2026-10-17-001,
 * EV-87 lot 5): TOTP (RFC 6238) and single-use recovery codes.
 */
export class UserMfaUseCase {
  private readonly mfaRepository: IUserMfaRepository;
  private readonly proof: UserMfaUseCaseDependencies["proof"];
  private readonly cipher: ISecretCipher;
  private readonly sessions: UserMfaUseCaseDependencies["sessions"];
  private readonly revokePendingMfa?: (userId: string) => void;
  private readonly logger: ILogger;
  private readonly now: () => number;

  public constructor(dependencies: UserMfaUseCaseDependencies) {
    const {
      mfaRepository,
      proof,
      cipher,
      sessions,
      revokePendingMfa,
      logger,
      now = Date.now,
    } = dependencies;
    this.mfaRepository = mfaRepository;
    this.proof = proof;
    this.cipher = cipher;
    this.sessions = sessions;
    this.revokePendingMfa = revokePendingMfa;
    this.logger = logger;
    this.now = now;
  }

  public async status(
    transactionId: string,
    userId: string,
  ): Promise<ResponseModel<MfaStatus>> {
    const response = new ResponseModel<MfaStatus>(transactionId);
    try {
      const record = await this.mfaRepository.findByUser(userId);
      const enabled = Boolean(record?.enabledAt);
      return response.withResponse({
        available: this.cipher.isAvailable(),
        enabled,
        recoveryCodesRemaining: enabled
          ? await this.mfaRepository.countUnusedRecoveryCodes(userId)
          : 0,
        proof: (await this.proof.kindOf(userId)) ?? "password",
      });
    } catch (error) {
      return this.systemError(response, "status", error);
    }
  }

  /**
   * Mails a code to an account without a password, its proof for this step
   * (AUTH-06). Refused when the step has nothing to do, so that no mail
   * leaves for nothing.
   */
  public async sendEmailCode(
    transactionId: string,
    userId: string,
    purpose: MfaEmailCodePurpose,
  ): Promise<ResponseModel<MfaEmailCodeSent>> {
    const response = new ResponseModel<MfaEmailCodeSent>(transactionId);
    if (!this.cipher.isAvailable()) {
      return this.unavailable(response);
    }
    try {
      const enabled = Boolean(
        (await this.mfaRepository.findByUser(userId))?.enabledAt,
      );
      if (purpose === "enrollment" && enabled) {
        return this.alreadyOn(response);
      }
      if (purpose === "disable" && !enabled) {
        return this.notOn(response);
      }
      const sending = await this.proof.sendCode(userId, purpose);
      if (sending.sent) {
        return response.withResponse({
          sentTo: sending.to,
          validForSeconds: Math.round(sending.validForMs / 1000),
        });
      }
      if (sending.reason === "not-sent") {
        return response.withError(
          DomainErrorCodes.UNAVAILABLE,
          "The email could not be sent. Please try again later.",
        );
      }
      return this.refused(response, sending.reason);
    } catch (error) {
      return this.systemError(response, "sendEmailCode", error);
    }
  }

  /**
   * Checks the proof (the password, or the mailed code for an account
   * without one), then draws a secret, kept until the first code.
   */
  public async startEnrollment(
    transactionId: string,
    userId: string,
    email: string,
    proof: MfaProof,
  ): Promise<ResponseModel<MfaEnrollment>> {
    const response = new ResponseModel<MfaEnrollment>(transactionId);
    if (!this.cipher.isAvailable()) {
      return this.unavailable(response);
    }
    try {
      const refusal = await this.proof.check(userId, "enrollment", proof);
      if (refusal) {
        return this.refused(response, refusal);
      }
      const record = await this.mfaRepository.findByUser(userId);
      if (record?.enabledAt) {
        return this.alreadyOn(response);
      }
      const secret = generateTotpSecret();
      const saved = await this.mfaRepository.savePending(
        userId,
        this.cipher.encrypt(secret, userId),
      );
      if (!saved) {
        return this.alreadyOn(response);
      }
      this.proof.settle(userId);
      return response.withResponse({
        otpauthUri: otpauthUri(MFA_ISSUER, email, secret),
        secret: base32Encode(secret),
      });
    } catch (error) {
      return this.systemError(response, "startEnrollment", error);
    }
  }

  /** A right first code turns the factor on and gives the recovery codes. */
  public async confirmEnrollment(
    transactionId: string,
    userId: string,
    code: string,
  ): Promise<ResponseModel<MfaRecoveryCodes>> {
    const response = new ResponseModel<MfaRecoveryCodes>(transactionId);
    if (!this.cipher.isAvailable()) {
      return this.unavailable(response);
    }
    try {
      const record = await this.mfaRepository.findByUser(userId);
      if (!record || record.enabledAt) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "No two-factor enrollment is in progress.",
        );
      }
      const step = verifyTotp(
        this.cipher.decrypt(record.secretEncrypted, userId),
        code,
        this.now(),
        null,
      );
      if (step === null) {
        return this.wrongCode(response);
      }
      const recoveryCodes = generateRecoveryCodes();
      const enabled = await this.mfaRepository.enable(
        userId,
        step,
        recoveryCodes.map(hashRecoveryCode),
      );
      if (!enabled) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "No two-factor enrollment is in progress.",
        );
      }
      this.logger.info(`[MFA] Two-factor authentication on for user ${userId}`);
      return response.withResponse({ recoveryCodes });
    } catch (error) {
      return this.systemError(response, "confirmEnrollment", error);
    }
  }

  /**
   * Needs the proof (the password, or the mailed code for an account
   * without one) and a code from the app or a recovery code.
   */
  public async disable(
    transactionId: string,
    userId: string,
    proof: MfaProof,
    code: string,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(transactionId);
    if (!this.cipher.isAvailable()) {
      return this.unavailable(response);
    }
    try {
      const refusal = await this.proof.check(userId, "disable", proof);
      if (refusal) {
        return this.refused(response, refusal);
      }
      const record = await this.mfaRepository.findByUser(userId);
      if (!record?.enabledAt) {
        return this.notOn(response);
      }
      if (!(await this.verifySecondFactor(record, code))) {
        return this.wrongCode(response);
      }
      // First, so that the factor is never removed with the sessions open
      await this.sessions.cutAll(userId, epochSecondsOf(this.now()));
      this.revokePendingMfa?.(userId);
      await this.mfaRepository.remove(userId);
      this.proof.settle(userId);
      this.logger.info(
        `[MFA] Two-factor authentication off for user ${userId}`,
      );
      return response.withResponse(null);
    } catch (error) {
      return this.systemError(response, "disable", error);
    }
  }

  /**
   * A code from the app (each step once) or an unused recovery code, which
   * is then spent.
   */
  public async verifySecondFactor(
    record: UserMfaRecord,
    code: string,
  ): Promise<boolean> {
    const step = verifyTotp(
      this.cipher.decrypt(record.secretEncrypted, record.userId),
      code,
      this.now(),
      record.lastUsedStep,
    );
    if (step !== null) {
      return this.mfaRepository.recordStep(record.userId, step);
    }
    const usedRecoveryCode = await this.mfaRepository.useRecoveryCode(
      record.userId,
      hashRecoveryCode(code),
    );
    if (usedRecoveryCode) {
      this.logger.info(`[MFA] Recovery code used by user ${record.userId}`);
    }
    return usedRecoveryCode;
  }

  private refused<T>(
    response: ResponseModel<T>,
    refusal: MfaProofRefusal,
  ): ResponseModel<T> {
    return response.withError(
      refusal === "closed"
        ? DomainErrorCodes.FORBIDDEN
        : DomainErrorCodes.INVALID_INPUT,
      PROOF_REFUSALS[refusal],
    );
  }

  private alreadyOn<T>(response: ResponseModel<T>): ResponseModel<T> {
    return response.withError(
      DomainErrorCodes.DUPLICATE_ENTITY,
      "Two-factor authentication is already on.",
    );
  }

  private notOn<T>(response: ResponseModel<T>): ResponseModel<T> {
    return response.withError(
      DomainErrorCodes.INVALID_INPUT,
      "Two-factor authentication is not on.",
    );
  }

  private wrongCode<T>(response: ResponseModel<T>): ResponseModel<T> {
    return response.withError(
      DomainErrorCodes.INVALID_INPUT,
      "The code is incorrect.",
    );
  }

  private unavailable<T>(response: ResponseModel<T>): ResponseModel<T> {
    return response.withError(
      DomainErrorCodes.UNAVAILABLE,
      "Two-factor authentication is not available yet.",
    );
  }

  private systemError<T>(
    response: ResponseModel<T>,
    operation: string,
    error: unknown,
  ): ResponseModel<T> {
    this.logger.err(`[MFA] ${operation} failed: ${errorMessage(error)}`);
    return response.withError(
      DomainErrorCodes.SYSTEM_ERROR,
      "Internal server error",
    );
  }
}
