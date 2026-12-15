import { PASSWORD_MAX_BYTES, PasswordPolicy } from "./PasswordPolicy.js";

describe("PasswordPolicy", () => {
  const policy = (
    values: Parameters<typeof PasswordPolicy.fromConfiguration>[0],
  ) => PasswordPolicy.fromConfiguration(values);

  it("keeps the current rule when no key is set", () => {
    expect(policy({}).toJSON()).toEqual({
      minLength: 8,
      maxLength: 64,
      requireUppercase: true,
      requireLowercase: true,
      requireNumbers: true,
      requireSpecial: true,
    });
  });

  it.each([
    ["below the floor", 4, 8],
    ["above the maximum", 100, 64],
    ["a decimal", 12.7, 12],
    ["not a number", "12", 8],
    ["infinite", Number.POSITIVE_INFINITY, 8],
  ])("bounds a minimum length %s", (_label, minLength, expected) => {
    expect(policy({ minLength }).minLength).toBe(expected);
  });

  it("ignores a flag that is not a boolean", () => {
    expect(policy({ requireSpecial: "false" }).requireSpecial).toBe(true);
  });

  it.each([
    ["a too short password", { minLength: 12 }, "Short1!aaaa", ["length"]],
    ["a missing number", {}, "NoNumber!!", ["number"]],
    ["a missing special character", {}, "NoSpecial12", ["special"]],
    ["a missing uppercase", {}, "lowercase1!", ["uppercase"]],
    ["a missing lowercase", {}, "UPPERCASE12!", ["lowercase"]],
  ])("reports %s", (_label, values, password, expected) => {
    expect(policy(values).violations(password)).toEqual(expected);
  });

  it("drops the rules that the keys turn off", () => {
    const relaxed = policy({
      requireUppercase: false,
      requireNumbers: false,
      requireSpecial: false,
    });

    expect(relaxed.violations("lowercase")).toEqual([]);
    expect(relaxed.describe()).toBe(
      "Password must be between 8 and 64 characters long and contain lowercase.",
    );
  });

  it("counts characters, not UTF-16 units", () => {
    expect(policy({}).violations("Café1!Bar🔒")).toEqual([]);
  });

  describe("bounds a password to the 72 bytes bcrypt reads (AUTH-14)", () => {
    // 2 bytes each in UTF-8: 36 of them fill the 72 bytes
    const accented = (count: number) => `Aa1!${"é".repeat(count - 4)}`;

    it("accepts 72 bytes", () => {
      const password = `${accented(4)}${"é".repeat(34)}`;
      expect(new TextEncoder().encode(password).length).toBe(
        PASSWORD_MAX_BYTES,
      );
      expect(policy({}).violations(password)).toEqual([]);
    });

    it("refuses 73 bytes under 64 characters", () => {
      const password = `${accented(4)}${"é".repeat(34)}x`;
      expect([...password].length).toBeLessThanOrEqual(64);
      expect(policy({}).violations(password)).toEqual(["bytes"]);
    });

    it("refuses 64 characters of four bytes each", () => {
      expect(policy({}).violations(`Aa1!${"🔒".repeat(60)}`)).toEqual([
        "bytes",
      ]);
    });

    it("leaves 64 ASCII characters alone", () => {
      expect(policy({}).violations(`Aa1!${"x".repeat(60)}`)).toEqual([]);
    });
  });

  it("states the configured length", () => {
    expect(policy({ minLength: 12 }).describe()).toBe(
      "Password must be between 12 and 64 characters long and contain uppercase, lowercase, number, and special character.",
    );
  });
});

describe("PasswordPolicy, length bounds (TST-BACK-07)", () => {
  const relaxed = PasswordPolicy.fromConfiguration({
    minLength: 12,
    requireUppercase: false,
    requireNumbers: false,
    requireSpecial: false,
  });

  it("accepts exactly the minimum and the maximum length", () => {
    expect(relaxed.violations("a".repeat(12))).toEqual([]);
    expect(relaxed.violations("a".repeat(64))).toEqual([]);
  });

  it("refuses one character under the minimum or over the maximum", () => {
    expect(relaxed.violations("a".repeat(11))).toEqual(["length"]);
    expect(relaxed.violations("a".repeat(65))).toEqual(["length"]);
  });
});
