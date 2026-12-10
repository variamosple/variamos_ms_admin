import { Credentials } from "./Credentials.js";

// EV-146 lot 1 (AUTH-04): an address typed in capitals opens the same account
describe("Credentials", () => {
  it("keeps the address cleaned and the password as typed", () => {
    const credentials = new Credentials(" Ana@Example.COM ", " Pass Word ");

    expect(credentials.email).toBe("ana@example.com");
    expect(credentials.password).toBe(" Pass Word ");
  });
});
