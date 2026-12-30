import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ISecretCipher } from "#src/Domain/Core/Secret/ISecretCipher.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IUserMfaRepository } from "#src/Domain/Mfa/Repository/IUserMfaRepository.js";
import type { PendingMfaSignIns } from "#src/Domain/Mfa/Service/PendingMfaSignIns.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { epochSecondsOf, isCutOff } from "#src/Domain/Session/SessionLimits.js";
import type {
  TrustedDeviceToken,
  TrustedDeviceUseCase,
} from "./TrustedDeviceUseCase.js";
import type { UserMfaUseCase } from "./UserMfaUseCase.js";

/** Wrong codes per account, whatever the number of password checks. */
export const MFA_SIGN_IN_FAILURES_PER_ACCOUNT = {
  windowMs: 15 * 60 * 1000,
  limit: 5,
} as const;

/** Hard cap on tracked accounts in memory so brute-force cannot leak unboundedly. */
const MAX_MFA_FAILURE_ACCOUNTS = 10_000;

/** What the second step of a sign-in reads and records. */
export interface MfaSignInUseCaseDependencies {
  mfaRepository: IUserMfaRepository;
  mfaUseCase: Pick<UserMfaUseCase, "verifySecondFactor">;
  cipher: ISecretCipher;
  pending: PendingMfaSignIns;
  trustedDevices: Pick<TrustedDeviceUseCase, "days" | "isTrusted" | "trust">;
  sessions?: Pick<ISessionCutoffRepository, "cutoffOf">;
  logger: ILogger;
  now?: () => number;
  maxTrackedAccounts?: number;
}

/**
 * The code asked after the password at sign-in. An account without second
 * factor signs in as before.
 */
export class MfaSignInUseCase {
  private readonly failures = new Map<string, number[]>();
  private lastPruneAt = 0;

  private readonly mfaRepository: IUserMfaRepository;
  private readonly mfaUseCase: Pick<UserMfaUseCase, "verifySecondFactor">;
  private readonly cipher: ISecretCipher;
  private readonly pending: PendingMfaSignIns;
  private readonly trustedDevices: Pick<
    TrustedDeviceUseCase,
    "days" | "isTrusted" | "trust"
  >;
  private readonly sessions?: Pick<ISessionCutoffRepository, "cutoffOf">;
  private readonly logger: ILogger;
  private readonly now: () => number;
  private readonly maxTrackedAccounts: number;

  public constructor(dependencies: MfaSignInUseCaseDependencies) {
    const {
      mfaRepository,
      mfaUseCase,
      cipher,
      pending,
      trustedDevices,
      sessions,
      logger,
      now = Date.now,
      maxTrackedAccounts = MAX_MFA_FAILURE_ACCOUNTS,
    } = dependencies;
    this.mfaRepository = mfaRepository;
    this.mfaUseCase = mfaUseCase;
    this.cipher = cipher;
    this.pending = pending;
    this.trustedDevices = trustedDevices;
    this.sessions = sessions;
    this.logger = logger;
    this.now = now;
    this.maxTrackedAccounts = maxTrackedAccounts;
  }

  /**
   * Called once the password is right: a token to send with the code, or
   * null when no code is needed (no second factor, or a browser the user
   * trusted). A storage error is thrown, so that the sign-in fails rather
   * than skipping the code.
   */
  public async begin(
    userId: string,
    deviceToken?: string,
  ): Promise<string | null> {
    const record = await this.mfaRepository.findByUser(userId);
    if (!record?.enabledAt) return null;
    if (await this.trustedDevices.isTrusted(userId, deviceToken)) {
      this.logger.info(
        `[MFA] User ${userId} signed in without a code on a trusted browser`,
      );
      return null;
    }
    return this.pending.create(userId);
  }

  /** Days a browser may skip the code; 0 when the option is off. */
  public trustedDeviceDays(): Promise<number> {
    return this.trustedDevices.days();
  }

  /**
   * After a right code, when the user asked not to be asked again here.
   * Never throws: the sign-in itself has succeeded.
   */
  public async trustDevice(userId: string): Promise<TrustedDeviceToken | null> {
    try {
      const trusted = await this.trustedDevices.trust(userId);
      if (trusted) {
        this.logger.info(`[MFA] User ${userId} trusted a browser`);
      }
      return trusted;
    } catch (error) {
      this.logger.warn(
        `[MFA] Could not trust the browser of user ${userId}: ${errorMessage(error)}`,
      );
      return null;
    }
  }

  /** The account of a pending sign-in, for the access journal. */
  public pendingUser(token: string): string | null {
    return this.pending.find(token);
  }

  /** Whether the token still refers to a pending sign-in not invalidated by a session cutoff. */
  public async hasPending(token: string): Promise<boolean> {
    const entry = token ? this.pending.entryOf(token) : null;
    if (!entry) return false;
    if (await this.isRevoked(entry.userId, entry.createdAt)) {
      this.pending.remove(token);
      return false;
    }
    return true;
  }

  public async complete(
    transactionId: string,
    token: string,
    code: string,
  ): Promise<ResponseModel<string>> {
    const response = new ResponseModel<string>(transactionId);
    const entry = token ? this.pending.entryOf(token) : null;
    if (!entry) {
      return response.withError(
        DomainErrorCodes.UNAUTHORIZED_ACCESS,
        "Your sign-in has expired, please sign in again.",
      );
    }
    const { userId, createdAt } = entry;
    if (await this.isRevoked(userId, createdAt)) {
      this.pending.remove(token);
      return response.withError(
        DomainErrorCodes.UNAUTHORIZED_ACCESS,
        "Your sign-in has expired, please sign in again.",
      );
    }
    if (this.recentFailures(userId) >= MFA_SIGN_IN_FAILURES_PER_ACCOUNT.limit) {
      this.pending.remove(token);
      return response.withError(
        DomainErrorCodes.TOO_MANY_REQUESTS,
        "Too many attempts. Please try again later.",
      );
    }
    if (!this.cipher.isAvailable()) {
      return response.withError(
        DomainErrorCodes.UNAVAILABLE,
        "Two-factor authentication is not available yet.",
      );
    }
    // Counted before the first await: parallel requests see each other
    if (!this.pending.claim(token)) {
      return response.withError(
        DomainErrorCodes.TOO_MANY_REQUESTS,
        "A code is already being checked. Please try again.",
      );
    }
    this.recordFailure(userId);
    try {
      const record = await this.mfaRepository.findByUser(userId);
      if (!record?.enabledAt) {
        // Turned off since the password check: start again
        this.pending.remove(token);
        this.failures.delete(userId);
        return response.withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          "Your sign-in has expired, please sign in again.",
        );
      }
      if (!(await this.mfaUseCase.verifySecondFactor(record, code))) {
        this.pending.release(token);
        this.warnWhenBlocked(userId);
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "The code is incorrect.",
        );
      }
      // Recheck cutoff after verifying the code in case sessions were revoked concurrently
      if (await this.isRevoked(userId, createdAt)) {
        this.pending.remove(token);
        this.failures.delete(userId);
        return response.withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          "Your sign-in has expired, please sign in again.",
        );
      }
      this.pending.remove(token);
      this.failures.delete(userId);
      return response.withResponse(userId);
    } catch (error) {
      this.pending.release(token);
      this.logger.err(`[MFA] Sign-in check failed: ${errorMessage(error)}`);
      return response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }
  }

  private async isRevoked(userId: string, createdAt: number): Promise<boolean> {
    if (!this.sessions) return false;
    const cutoff = await this.sessions.cutoffOf(userId);
    return isCutOff(epochSecondsOf(createdAt), cutoff);
  }

  private recentFailures(userId: string): number {
    const since = this.now() - MFA_SIGN_IN_FAILURES_PER_ACCOUNT.windowMs;
    const recent = (this.failures.get(userId) ?? []).filter((t) => t > since);
    if (recent.length === 0) {
      this.failures.delete(userId);
    } else {
      this.failures.set(userId, recent);
    }
    return recent.length;
  }

  /** Counted as a failure until the code proves right. */
  private recordFailure(userId: string): void {
    const now = this.now();
    if (now - this.lastPruneAt >= MFA_SIGN_IN_FAILURES_PER_ACCOUNT.windowMs) {
      this.pruneExpired(now);
    }
    const since = now - MFA_SIGN_IN_FAILURES_PER_ACCOUNT.windowMs;
    const recent = (this.failures.get(userId) ?? []).filter((t) => t > since);
    // Refresh insertion order so active accounts stay at the tail
    this.failures.delete(userId);
    if (this.failures.size >= this.maxTrackedAccounts) {
      this.pruneExpired(now);
      while (this.failures.size >= this.maxTrackedAccounts) {
        const oldest = this.failures.keys().next().value;
        if (oldest === undefined) break;
        this.failures.delete(oldest);
      }
    }
    this.failures.set(userId, [...recent, now]);
  }

  private pruneExpired(now: number): void {
    this.lastPruneAt = now;
    const since = now - MFA_SIGN_IN_FAILURES_PER_ACCOUNT.windowMs;
    for (const [account, timestamps] of this.failures) {
      const recent = timestamps.filter((t) => t > since);
      if (recent.length === 0) {
        this.failures.delete(account);
      } else if (recent.length !== timestamps.length) {
        this.failures.set(account, recent);
      }
    }
  }

  private warnWhenBlocked(userId: string): void {
    const count = this.failures.get(userId)?.length ?? 0;
    if (count === MFA_SIGN_IN_FAILURES_PER_ACCOUNT.limit) {
      this.logger.warn(
        `[MFA] User ${userId} blocked for 15 min after ${count} wrong sign-in codes`,
      );
    }
  }
}
