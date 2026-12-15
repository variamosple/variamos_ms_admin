import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Email } from "./Email.js";
import { Password } from "./Password.js";
import { UserRegistration } from "./UserRegistration.js";

const PASSWORD = "correct-horse-battery";
const REQUIRED =
  "Full name, Email and password, and password confirmation are required.";
const MISMATCH = "Password and password confirmation do not match.";

const invalidInput = (message: string) =>
  expect.objectContaining({ code: DomainErrorCodes.INVALID_INPUT, message });

const fullBuilder = () =>
  UserRegistration.builder()
    .setName("Ada Lovelace")
    .setEmail(" Ada@Example.org ")
    .setPassword(PASSWORD)
    .setPasswordConfirmation(PASSWORD);

describe("UserRegistration (TST-BACK-07)", () => {
  it("keeps the name, the cleaned address and the password", () => {
    const registration = fullBuilder().build();

    expect(registration).toBeInstanceOf(UserRegistration);
    expect(registration.name).toBe("Ada Lovelace");
    expect(registration.email).toBe("ada@example.org");
    expect(registration.password).toBe(PASSWORD);
    expect(registration.passwordConfirmation).toBe(PASSWORD);
  });

  it("takes an address and a password already checked", () => {
    const registration = new UserRegistration(
      "Ada",
      new Email("ada@example.org"),
      new Password(PASSWORD),
      PASSWORD,
    );

    expect(registration.email).toBe("ada@example.org");
    expect(registration.password).toBe(PASSWORD);
  });

  it.each([
    ["setName", ""],
    ["setEmail", ""],
    ["setPassword", ""],
    ["setPasswordConfirmation", ""],
  ] as const)("refuses a registration whose %s is empty", (setter, value) => {
    expect(() => fullBuilder()[setter](value).build()).toThrow(
      invalidInput(REQUIRED),
    );
  });

  it("refuses a name made of spaces", () => {
    expect(() => fullBuilder().setName("   ").build()).toThrow(
      invalidInput(REQUIRED),
    );
  });

  it("refuses a confirmation that differs from the password", () => {
    expect(() =>
      fullBuilder().setPasswordConfirmation(`${PASSWORD}x`).build(),
    ).toThrow(invalidInput(MISMATCH));
    expect(
      () => new UserRegistration("Ada", "ada@example.org", PASSWORD, "other"),
    ).toThrow(invalidInput(MISMATCH));
  });

  it("refuses a malformed address or a password under the policy", () => {
    expect(() => fullBuilder().setEmail("ada.example.org").build()).toThrow(
      invalidInput("Invalid email format."),
    );
    expect(() =>
      fullBuilder()
        .setPassword("short")
        .setPasswordConfirmation("short")
        .build(),
    ).toThrow(
      expect.objectContaining({ code: DomainErrorCodes.INVALID_INPUT }),
    );
    expect(
      () => new UserRegistration("Ada", "ada.example.org", PASSWORD, PASSWORD),
    ).toThrow(invalidInput("Invalid email format."));
  });
});
