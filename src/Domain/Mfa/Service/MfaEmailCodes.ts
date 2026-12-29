import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

/** How long a code sent by e-mail may be typed. */
export const MFA_EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
/** Wrong tries on one code before it is dropped. */
export const MFA_EMAIL_CODE_MAX_ATTEMPTS = 5;
/** Eight digits: not mistaken for the six of an authenticator app. */
const MFA_EMAIL_CODE_DIGITS = 8;

/** The step of the second factor a code was asked for. */
export type MfaEmailCodePurpose = "enrollment" | "disable";

interface SentCode {
  purpose: MfaEmailCodePurpose;
  salt: Buffer;
  hash: Buffer;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

const hashOf = (salt: Buffer, code: string) =>
  createHash("sha256").update(salt).update(code).digest();

/** Digits only: spaces or a dash typed in the middle are left out. */
const normalize = (code: string) => code.replace(/[\s-]/g, "");

/**
 * Codes mailed to an account without a password, its proof before it turns
 * its second factor on or off (AUTH-06, D-auth06). One live code per
 * account, for one step, used once; only a salted hash is kept. Kept in
 * memory, as the service runs as a single instance: a restart only asks
 * for another code.
 */
export class MfaEmailCodes {
  private readonly codes = new Map<string, SentCode>();

  public constructor(private readonly now: () => number = Date.now) {}

  /** Draws a code for this step; it replaces the one sent before. */
  public issue(userId: string, purpose: MfaEmailCodePurpose): string {
    this.prune();
    const now = this.now();
    const code = randomInt(0, 10 ** MFA_EMAIL_CODE_DIGITS)
      .toString()
      .padStart(MFA_EMAIL_CODE_DIGITS, "0");
    const salt = randomBytes(16);
    this.codes.set(userId, {
      purpose,
      salt,
      hash: hashOf(salt, code),
      createdAt: now,
      expiresAt: now + MFA_EMAIL_CODE_TTL_MS,
      attempts: 0,
    });
    return code;
  }

  /** Issuance time of the live code of the account, or null when absent/expired. */
  public createdAtOf(userId: string): number | null {
    const entry = this.codes.get(userId);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.codes.delete(userId);
      return null;
    }
    return entry.createdAt;
  }

  /** Drops the code: its mail could not leave, or its step is done. */
  public withdraw(userId: string): void {
    this.codes.delete(userId);
  }

  /**
   * Whether this is the live code of the account for this step. A wrong
   * one counts, and the last allowed try drops it. A right one stays until
   * the step is done (withdraw): a wrong code from the app does not cost
   * another mail.
   */
  public verify(
    userId: string,
    purpose: MfaEmailCodePurpose,
    code: string,
  ): boolean {
    const entry = this.codes.get(userId);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.codes.delete(userId);
      return false;
    }
    const matches =
      entry.purpose === purpose &&
      timingSafeEqual(entry.hash, hashOf(entry.salt, normalize(code)));
    if (matches) return true;
    entry.attempts += 1;
    if (entry.attempts >= MFA_EMAIL_CODE_MAX_ATTEMPTS) {
      this.codes.delete(userId);
    }
    return false;
  }

  private prune(): void {
    const now = this.now();
    for (const [userId, entry] of this.codes) {
      if (now >= entry.expiresAt) this.codes.delete(userId);
    }
  }
}
