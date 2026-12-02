import {
  GUEST_SECRET_MAX,
  hashGuestSecret,
  isGuestSecret,
  newGuestSecret,
} from "./GuestSecret.js";

/** The secret handed to a guest (EV-146, SEC-14). */
describe("GuestSecret", () => {
  it("draws 32 random bytes in base64url", () => {
    const secrets = new Set(Array.from({ length: 50 }, newGuestSecret));

    expect(secrets.size).toBe(50);
    for (const secret of secrets) {
      expect(secret).toMatch(/^[\w-]{43}$/);
      expect(secret.length).toBeLessThanOrEqual(GUEST_SECRET_MAX);
    }
  });

  it("stores only the SHA-256 in hexadecimal", () => {
    expect(hashGuestSecret("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("recognizes the secret of a stored hash, and only it", () => {
    const secret = newGuestSecret();
    const stored = hashGuestSecret(secret);

    expect(isGuestSecret(secret, stored)).toBe(true);
    expect(isGuestSecret(`${secret}x`, stored)).toBe(false);
    expect(isGuestSecret(newGuestSecret(), stored)).toBe(false);
  });

  it.each(["", "abc", "z".repeat(64)])(
    "never matches a stored value that is not a hash: %s",
    (stored) => {
      expect(isGuestSecret("anything", stored)).toBe(false);
    },
  );
});
