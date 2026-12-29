import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { epochSecondsOf, isCutOff } from "#src/Domain/Session/SessionLimits.js";
import { accountRefusalOf } from "#src/Domain/User/Entity/AccountAccess.js";
import type { IUserSignInRepository } from "#src/Domain/User/IUserSignInRepository.js";
import type { IAccountPasswordCheck } from "#src/Domain/User/Service/AccountPasswordService.js";
import {
  MFA_EMAIL_CODE_TTL_MS,
  type MfaEmailCodePurpose,
  type MfaEmailCodes,
} from "./MfaEmailCodes.js";

/** What an account gives before it turns its second factor on or off. */
export type MfaProofKind = "password" | "email";

/** The proof sent with the step: the password, or the code mailed. */
export type MfaProof = { password: string } | { emailCode: string };

/** Why a proof is refused. */
export type MfaProofRefusal =
  /** The password is wrong. */
  | "wrong-password"
  /** A password for an account that has none (AUTH-06). */
  | "no-password"
  /** The mailed code is wrong, used, expired or for another step. */
  | "wrong-code"
  /** A mailed code for an account that keeps its password as proof. */
  | "has-password"
  /** The account is unknown, disabled or deleted. */
  | "closed";

export type MfaCodeSending =
  | { sent: true; to: string; validForMs: number }
  | { sent: false; reason: "has-password" | "closed" | "not-sent" };

export interface MfaProofServiceDependencies {
  accounts: Pick<IUserSignInRepository, "findPasswordAccount">;
  passwordCheck: IAccountPasswordCheck;
  codes: MfaEmailCodes;
  mailService: Pick<IMailService, "sendMfaEmailCodeMail">;
  sessions?: Pick<ISessionCutoffRepository, "cutoffOf">;
  logger: ILogger;
}

/**
 * The proof asked before the second factor changes (AUTH-06, D-auth06 of
 * 2026-12-07): an account with a password gives it, as before; an account
 * without one (a Google account) gives a code mailed to its address. The
 * kind is read from the account, never chosen by the browser.
 */
export class MfaProofService {
  public constructor(private readonly deps: MfaProofServiceDependencies) {}

  /** The proof this account gives, or null when it is unknown or closed. */
  public async kindOf(userId: string): Promise<MfaProofKind | null> {
    const account = await this.deps.accounts.findPasswordAccount({
      id: userId,
    });
    if (!account || accountRefusalOf(account.user) !== null) return null;
    return account.passwordHash ? "password" : "email";
  }

  /**
   * Mails a code for this step to the address of the account, if it has no
   * password. A mail the server could not take nor queue drops the code.
   */
  public async sendCode(
    userId: string,
    purpose: MfaEmailCodePurpose,
  ): Promise<MfaCodeSending> {
    const account = await this.deps.accounts.findPasswordAccount({
      id: userId,
    });
    if (!account || accountRefusalOf(account.user) !== null) {
      return { sent: false, reason: "closed" };
    }
    if (account.passwordHash) return { sent: false, reason: "has-password" };
    const code = this.deps.codes.issue(userId, purpose);
    const outcome = await this.deps.mailService.sendMfaEmailCodeMail(
      account.user.email,
      code,
      purpose,
      MFA_EMAIL_CODE_TTL_MS,
    );
    if (outcome === "abandoned") {
      this.deps.codes.withdraw(userId);
      this.deps.logger.err(`[MFA] Email code not sent for user ${userId}`);
      return { sent: false, reason: "not-sent" };
    }
    this.deps.logger.info(
      `[MFA] Email code for ${purpose} ${outcome} for user ${userId}`,
    );
    return {
      sent: true,
      to: account.user.email,
      validForMs: MFA_EMAIL_CODE_TTL_MS,
    };
  }

  /**
   * Null when the proof is right. A right mailed code stays usable until
   * the step is done (settle), so that a wrong code from the app does not
   * cost another mail.
   */
  public async check(
    userId: string,
    purpose: MfaEmailCodePurpose,
    proof: MfaProof,
  ): Promise<MfaProofRefusal | null> {
    const kind = await this.kindOf(userId);
    if (kind === null) return "closed";
    if (kind === "password") {
      if (!("password" in proof)) return "has-password";
      return (await this.deps.passwordCheck.verifyPassword(
        userId,
        proof.password,
      ))
        ? null
        : "wrong-password";
    }
    if (!("emailCode" in proof)) return "no-password";
    const createdAt = this.deps.codes.createdAtOf(userId);
    if (createdAt === null) return "wrong-code";
    if (this.deps.sessions) {
      const cutoff = await this.deps.sessions.cutoffOf(userId);
      if (isCutOff(epochSecondsOf(createdAt), cutoff)) {
        this.deps.codes.withdraw(userId);
        return "wrong-code";
      }
    }
    return this.deps.codes.verify(userId, purpose, proof.emailCode)
      ? null
      : "wrong-code";
  }

  /** The step is done: its mailed code, if any, no longer works. */
  public settle(userId: string): void {
    this.deps.codes.withdraw(userId);
  }
}
