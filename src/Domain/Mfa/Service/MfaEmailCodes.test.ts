import {
  MFA_EMAIL_CODE_MAX_ATTEMPTS,
  MFA_EMAIL_CODE_TTL_MS,
  MfaEmailCodes,
} from "./MfaEmailCodes.js";

const USER = "user-1";

describe("MfaEmailCodes", () => {
  let now: number;
  let codes: MfaEmailCodes;

  beforeEach(() => {
    now = 1_800_000_000_000;
    codes = new MfaEmailCodes(() => now);
  });

  it("draws eight digits, different from one draw to the next", () => {
    const drawn = new Set(
      Array.from({ length: 20 }, () => codes.issue(USER, "enrollment")),
    );

    for (const code of drawn) expect(code).toMatch(/^\d{8}$/);
    expect(drawn.size).toBeGreaterThan(1);
  });

  it("accepts the code for its step until withdrawn, spaces or a dash aside", () => {
    const code = codes.issue(USER, "enrollment");
    const typed = `${code.slice(0, 4)}-${code.slice(4)} `;

    expect(codes.verify(USER, "enrollment", typed)).toBe(true);
    expect(codes.verify(USER, "enrollment", code)).toBe(true);
    codes.withdraw(USER);
    expect(codes.verify(USER, "enrollment", code)).toBe(false);
  });

  it("refuses the code for another step or another account", () => {
    const code = codes.issue(USER, "enrollment");

    expect(codes.verify(USER, "disable", code)).toBe(false);
    expect(codes.verify("user-2", "enrollment", code)).toBe(false);
  });

  it("keeps only the last code of an account", () => {
    const first = codes.issue(USER, "enrollment");
    let second = codes.issue(USER, "enrollment");
    while (second === first) second = codes.issue(USER, "enrollment");

    expect(codes.verify(USER, "enrollment", first)).toBe(false);
    expect(codes.verify(USER, "enrollment", second)).toBe(true);
  });

  it("drops the code once it expires", () => {
    const code = codes.issue(USER, "disable");
    now += MFA_EMAIL_CODE_TTL_MS - 1;
    expect(codes.verify(USER, "disable", code)).toBe(true);

    now += 1;
    expect(codes.verify(USER, "disable", code)).toBe(false);
    now -= 1;
    expect(codes.verify(USER, "disable", code)).toBe(false);
  });

  it("drops the code after the last allowed wrong try", () => {
    const code = codes.issue(USER, "enrollment");
    const wrong = code === "00000000" ? "11111111" : "00000000";
    for (let i = 1; i < MFA_EMAIL_CODE_MAX_ATTEMPTS; i++) {
      expect(codes.verify(USER, "enrollment", wrong)).toBe(false);
    }
    expect(codes.verify(USER, "enrollment", code)).toBe(true);

    expect(codes.verify(USER, "enrollment", wrong)).toBe(false);
    expect(codes.verify(USER, "enrollment", code)).toBe(false);
  });

  it("forgets the expired codes of other accounts when it draws one", () => {
    const old = codes.issue("user-2", "enrollment");
    now += MFA_EMAIL_CODE_TTL_MS;
    codes.issue(USER, "enrollment");
    now -= MFA_EMAIL_CODE_TTL_MS;

    expect(codes.verify("user-2", "enrollment", old)).toBe(false);
  });
});
