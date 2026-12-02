import { maskedEmail, recipientUserOf } from "./RecipientChoice.js";

describe("maskedEmail (FEA-11)", () => {
  it.each([
    ["ana.lopez@example.org", "an•••@example.org"],
    ["bo@example.org", "b•••@example.org"],
    ["a@example.org", "a•••@example.org"],
    ["first@second@example.org", "fi•••@example.org"],
    ["no-at-sign", "•••"],
    ["@example.org", "•••"],
    ["", "•••"],
  ])("masks %j as %j", (email, masked) => {
    expect(maskedEmail(email)).toBe(masked);
  });
});

describe("recipientUserOf", () => {
  it("keeps the names and masks the address", () => {
    expect(
      recipientUserOf({
        id: "u-1",
        name: "Ana",
        user: "ana",
        email: "ana@example.org",
      }),
    ).toEqual({
      id: "u-1",
      name: "Ana",
      user: "ana",
      email: "an•••@example.org",
    });
  });
});
