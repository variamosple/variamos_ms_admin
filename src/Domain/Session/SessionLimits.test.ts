import {
  epochSecondsOf,
  isCutOff,
  isPastMaxAge,
  SESSION_MAX_AGE_SECONDS,
  sessionStartOf,
} from "./SessionLimits.js";

describe("session limits (EV-163, ADR-0139)", () => {
  const signIn = 1_800_000_000;

  it("lasts 7 days", () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(604_800);
  });

  it("gives the time in whole seconds", () => {
    expect(epochSecondsOf(1_800_000_000_999)).toBe(1_800_000_000);
    expect(epochSecondsOf(1_800_000_001_000)).toBe(1_800_000_001);
  });

  describe("isPastMaxAge", () => {
    const end = (signIn + SESSION_MAX_AGE_SECONDS) * 1000;

    it("keeps a session up to 7 days after its sign-in, not after", () => {
      expect(isPastMaxAge(signIn, end)).toBe(false);
      expect(isPastMaxAge(signIn, end + 1)).toBe(true);
    });

    it("keeps a token without auth_time: it gets one when renewed", () => {
      expect(isPastMaxAge(undefined, Number.MAX_SAFE_INTEGER)).toBe(false);
    });
  });

  describe("sessionStartOf", () => {
    it("reads the sign-in, else the last renewal", () => {
      expect(sessionStartOf({ auth_time: 10, iat: 20 })).toBe(10);
      expect(sessionStartOf({ iat: 20 })).toBe(20);
      expect(sessionStartOf({})).toBeUndefined();
    });
  });

  describe("isCutOff", () => {
    it("ends a session signed in before the cutoff", () => {
      expect(isCutOff(signIn - 1, signIn)).toBe(true);
    });

    it("keeps a session of the same second or later", () => {
      expect(isCutOff(signIn, signIn)).toBe(false);
      expect(isCutOff(signIn + 1, signIn)).toBe(false);
    });

    it("keeps every session of an account never cut", () => {
      expect(isCutOff(0, null)).toBe(false);
      expect(isCutOff(undefined, null)).toBe(false);
    });

    it("ends a session of unknown start once the account is cut", () => {
      expect(isCutOff(undefined, signIn)).toBe(true);
    });
  });
});
