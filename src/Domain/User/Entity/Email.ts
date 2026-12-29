import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
export class Email {
  private readonly value: string;
  /**
   * An address without spaces, with one "@" after at least one character,
   * then a domain with a dot that neither starts nor ends it. Read in one
   * pass: the former expression /^[^\s@]+@[^\s@]+\.[^\s@]+$/ accepted the
   * same addresses in a time quadratic in the length (9 s on 100,000
   * characters).
   */
  private static isWellFormed(address: string): boolean {
    if (address.includes("\0")) return false;
    const parts = address.split("@");
    if (parts.length !== 2 || /\s/.test(address)) return false;
    const [local = "", domain = ""] = parts;
    return local.length > 0 && domain.slice(1, -1).includes(".");
  }

  /**
   * The address as stored once cleaned: trimmed and in lower case. Every
   * address received is compared in this form (EV-146 lot 1, AUTH-04).
   */
  public static clean(value: string | null | undefined): string {
    return (value || "").trim().toLowerCase();
  }

  /** Whether an address would be accepted, without throwing. */
  public static isValid(value: string | null | undefined): boolean {
    const cleaned = Email.clean(value);
    return cleaned !== "" && Email.isWellFormed(cleaned);
  }

  public constructor(value: string) {
    const cleaned = Email.clean(value);
    if (!cleaned || !Email.isWellFormed(cleaned)) {
      throw new DomainError(
        DomainErrorCodes.INVALID_INPUT,
        "Invalid email format.",
      );
    }
    this.value = cleaned;
  }

  public getValue(): string {
    return this.value;
  }

  public equals(other: Email): boolean {
    return this.value === other.getValue();
  }
}
