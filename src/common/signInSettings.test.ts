import { COOKIE_MAX_AGE_MS, checkSignInSettings } from "./signInSettings.js";

/** The cookie and Google settings checked at start-up (INF-03, AUTH-17). */
const production: NodeJS.ProcessEnv = {
  CORS_ALLOWED_ORIGINS: "https://app.example.com,http://localhost:3000",
  SECURE_COOKIE: "true",
  COOKIE_EXP_IN_MS: "28800000",
  GOOGLE_CLIENT_ID: "test-google-client",
};

describe("checkSignInSettings in production", () => {
  const check = (env: NodeJS.ProcessEnv) =>
    checkSignInSettings(env, "production");

  it("accepts the expected settings", () => {
    expect(check(production)).toEqual({ errors: [], warnings: [] });
  });

  it.each([undefined, "false", "TRUE", "1", " true"])(
    "refuses SECURE_COOKIE=%s behind an https origin",
    (value) => {
      const { errors } = check({ ...production, SECURE_COOKIE: value });

      expect(errors).toContain(
        "SECURE_COOKIE is not true while an origin of CORS_ALLOWED_ORIGINS is https: the session cookie could travel unencrypted",
      );
    },
  );

  it("accepts SECURE_COOKIE=false when every origin is plain http, as in the development kit", () => {
    const { errors } = check({
      ...production,
      CORS_ALLOWED_ORIGINS: "http://localhost:8090",
      SECURE_COOKIE: "false",
    });

    expect(errors).toEqual([]);
  });

  it("refuses a spelling of SECURE_COOKIE read as false", () => {
    const { errors } = check({
      ...production,
      CORS_ALLOWED_ORIGINS: "http://localhost:8090",
      SECURE_COOKIE: "yes",
    });

    expect(errors).toEqual([
      "SECURE_COOKIE is neither true nor false: it is read as false",
    ]);
  });

  it.each([
    undefined,
    "",
    "0",
    "-1",
    "1.5",
    "8h",
    "1e9",
    String(COOKIE_MAX_AGE_MS + 1),
  ])("refuses COOKIE_EXP_IN_MS=%s", (value) => {
    const { errors } = check({ ...production, COOKIE_EXP_IN_MS: value });

    expect(errors).toEqual([
      "COOKIE_EXP_IN_MS is not a whole number of milliseconds between 1 and 30 days",
    ]);
  });

  it.each(["1", String(COOKIE_MAX_AGE_MS)])(
    "accepts COOKIE_EXP_IN_MS=%s",
    (value) => {
      expect(check({ ...production, COOKIE_EXP_IN_MS: value }).errors).toEqual(
        [],
      );
    },
  );

  it("warns, without stopping, when GOOGLE_CLIENT_ID is not set", () => {
    expect(check({ ...production, GOOGLE_CLIENT_ID: " " })).toEqual({
      errors: [],
      warnings: ["GOOGLE_CLIENT_ID is not set: sign-in with Google is refused"],
    });
  });

  it("never writes a value in a message", () => {
    const { errors } = check({
      CORS_ALLOWED_ORIGINS: "https://app.example.com",
      SECURE_COOKIE: "secret-looking-value",
      COOKIE_EXP_IN_MS: "secret-looking-value",
    });

    expect(errors.join(" ")).not.toContain("secret-looking-value");
  });
});

describe("checkSignInSettings outside production", () => {
  it("only warns", () => {
    const result = checkSignInSettings(
      { CORS_ALLOWED_ORIGINS: "https://app.example.com" },
      "development",
    );

    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      "COOKIE_EXP_IN_MS is not a whole number of milliseconds between 1 and 30 days",
      "GOOGLE_CLIENT_ID is not set: sign-in with Google is refused",
    ]);
  });
});
