import { Visit } from "./Visit.js";

describe("Visit (TST-BACK-07)", () => {
  it("keeps the page, the visitor and the country", () => {
    expect(new Visit("home", "u-ana", "CO")).toEqual({
      pageId: "home",
      userId: "u-ana",
      countryCode: "CO",
    });
  });

  it.each([undefined, null, ""])(
    "records no country for %j, never an empty code",
    (countryCode) => {
      expect(new Visit("home", "u-ana", countryCode).countryCode).toBeNull();
    },
  );
});
