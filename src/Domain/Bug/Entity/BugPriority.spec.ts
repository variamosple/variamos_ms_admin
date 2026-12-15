import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { BugPriority } from "./BugPriority.js";

describe("BugPriority Value Object", () => {
  it("should create a valid priority successfully", () => {
    expect(new BugPriority("low").getValue()).toBe("low");
    expect(new BugPriority("MEDIUM").getValue()).toBe("medium");
    expect(new BugPriority("high").getValue()).toBe("high");
    expect(new BugPriority("Critical").getValue()).toBe("critical");
  });

  it.each(["", "urgent", "blocker"])(
    "should throw an error for the invalid priority %j",
    (value) => {
      expect(() => new BugPriority(value)).toThrow(
        "Bug priority must be one of: low, medium, high, critical.",
      );
    },
  );
});

describe("BugPriority.parse, missing value (TST-BACK-07)", () => {
  it.each([undefined, null])(
    "refuses %j as invalid input, not as a crash",
    (value) => {
      expect(() => BugPriority.parse(value as unknown as string)).toThrow(
        expect.objectContaining({
          code: DomainErrorCodes.INVALID_INPUT,
          message: "Bug priority must be one of: low, medium, high, critical.",
        }),
      );
    },
  );
});
