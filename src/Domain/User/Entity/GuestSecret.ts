import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * The secret of a guest (EV-146, SEC-14). The admin hands it to the browser
 * with the identifier of the guest; the browser shows both to come back.
 * Only its SHA-256 is stored: the table cannot be used to pass for a guest.
 */

/** 32 random bytes in base64url: 43 characters. */
export const newGuestSecret = (): string =>
  randomBytes(32).toString("base64url");

/** The longest secret read from a request. */
export const GUEST_SECRET_MAX = 128;

export const hashGuestSecret = (secret: string): string =>
  createHash("sha256").update(secret).digest("hex");

/** Whether the secret is the one whose hash is stored, in constant time. */
export const isGuestSecret = (secret: string, storedHash: string): boolean => {
  const given = Buffer.from(hashGuestSecret(secret), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
};

/** What a browser shows to sign in as a guest; null fields for a new one. */
export interface GuestSignIn {
  guestId: string | null;
  guestSecret: string | null;
}
