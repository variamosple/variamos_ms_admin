import {
  decideGoogleSignIn,
  type GoogleProfile,
  isGoogleAuthoritative,
  isVerifiedClaim,
  SIGN_UP_STAMP_MS,
  signedInSinceCreation,
} from "./GoogleIdentity.js";

const profile = (over: Partial<GoogleProfile> = {}): GoogleProfile => ({
  sub: "sub-1",
  email: "someone@outlook.com",
  name: "Someone",
  emailVerified: true,
  ...over,
});

describe("Google identity (EV-70 lot 5)", () => {
  it.each([
    [true, true],
    ["true", true],
    [false, false],
    ["false", false],
    [undefined, false],
    [1, false],
  ])("reads the email_verified claim %j as %s", (claim, verified) => {
    expect(isVerifiedClaim(claim)).toBe(verified);
  });

  it.each([
    ["a Gmail address", profile({ email: "Someone@Gmail.com" }), true],
    [
      "a verified Workspace address",
      profile({ email: "a@uni.edu", hostedDomain: "uni.edu" }),
      true,
    ],
    [
      "an unverified Workspace address",
      profile({
        email: "a@uni.edu",
        hostedDomain: "uni.edu",
        emailVerified: false,
      }),
      false,
    ],
    ["any other address", profile(), false],
    [
      "an address that only ends like Gmail",
      profile({ email: "a@notgmail.com" }),
      false,
    ],
  ])("vouches or not for %s", (_label, p, expected) => {
    expect(isGoogleAuthoritative(p)).toBe(expected);
  });

  it("opens nothing for an unverified address, even a linked one", () => {
    expect(
      decideGoogleSignIn(profile({ emailVerified: false }), { kind: "linked" }),
    ).toEqual({ action: "refuse", reason: "google_email_unverified" });
  });

  it("opens a linked account and creates an unknown one", () => {
    expect(decideGoogleSignIn(profile(), { kind: "linked" })).toEqual({
      action: "sign-in",
    });
    expect(decideGoogleSignIn(profile(), { kind: "none" })).toEqual({
      action: "create",
    });
  });

  it.each([
    ["Gmail, with a password", profile({ email: "a@gmail.com" }), true, "link"],
    ["other, without a password", profile(), false, "link"],
    ["other, with a password", profile(), true, "refuse"],
    [
      "Workspace, with a password",
      profile({ email: "a@uni.edu", hostedDomain: "uni.edu" }),
      true,
      "link",
    ],
  ])("found by its address (%s): %s", (_label, p, hasPassword, action) => {
    expect(
      decideGoogleSignIn(p, {
        kind: "by-email",
        hasPassword,
        signedInSinceCreation: true,
      }).action,
    ).toBe(action);
  });

  describe("drops a password nobody ever signed in with (AUTH-07)", () => {
    const gmail = profile({ email: "a@gmail.com" });
    const byEmail = (hasPassword: boolean, signedIn: boolean) => ({
      kind: "by-email" as const,
      hasPassword,
      signedInSinceCreation: signedIn,
    });

    it("when Google vouches for the address", () => {
      expect(decideGoogleSignIn(gmail, byEmail(true, false))).toEqual({
        action: "link",
        dropPassword: true,
      });
    });

    it("not once the account was signed in to", () => {
      expect(decideGoogleSignIn(gmail, byEmail(true, true))).toEqual({
        action: "link",
        dropPassword: false,
      });
    });

    it("not for an account without a password", () => {
      expect(decideGoogleSignIn(profile(), byEmail(false, false))).toEqual({
        action: "link",
        dropPassword: false,
      });
    });

    it("never for an address Google does not vouch for: refused", () => {
      expect(decideGoogleSignIn(profile(), byEmail(true, false))).toEqual({
        action: "refuse",
        reason: "google_password_account",
      });
    });
  });

  describe("signedInSinceCreation", () => {
    const createdAt = new Date("2026-12-01T10:00:00.000Z");
    const msLater = (ms: number) => new Date(createdAt.getTime() + ms);

    it.each([
      ["no last sign-in", { createdAt, lastLogin: null }, false],
      ["the sign-up stamp", { createdAt, lastLogin: msLater(3) }, false],
      [
        "a sign-in at the bound",
        { createdAt, lastLogin: msLater(SIGN_UP_STAMP_MS) },
        false,
      ],
      [
        "a sign-in past the bound",
        { createdAt, lastLogin: msLater(SIGN_UP_STAMP_MS + 1) },
        true,
      ],
      [
        "a sign-in without a creation date",
        { createdAt: null, lastLogin: msLater(0) },
        true,
      ],
      ["no dates at all", {}, false],
    ])("%s: %s", (_label, account, expected) => {
      expect(signedInSinceCreation(account)).toBe(expected);
    });
  });
});
