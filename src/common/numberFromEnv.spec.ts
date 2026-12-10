import logger from "#src/common/logger.js";
import { numberFromEnv } from "./numberFromEnv.js";

const NAME = "SMTP_PORT";

describe("numberFromEnv", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it("takes the default without a warning when the variable is absent", () => {
    expect(numberFromEnv(NAME, undefined, 587)).toBe(587);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["blank", "  "],
    ["not a number", "ten"],
    ["infinite", "Infinity"],
  ])(
    "takes the default and names the variable when the value is %s",
    (_case, value) => {
      expect(numberFromEnv(NAME, value, 587)).toBe(587);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "SMTP_PORT is set but is not a number: 587 is used",
      );
    },
  );

  it("never writes the rejected value", () => {
    numberFromEnv(NAME, "secret-looking", 587);

    expect(String(warn.mock.calls[0]?.[0])).not.toContain("secret-looking");
  });

  it.each([
    ["465", 465],
    ["0", 0],
    [" 12 ", 12],
  ])("reads %j as %i without a warning", (value, expected) => {
    expect(numberFromEnv(NAME, value, 587)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });
});
