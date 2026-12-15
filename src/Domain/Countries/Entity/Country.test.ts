import { Country, type CountryFields } from "./Country.js";

const colombia: CountryFields = {
  code: "CO",
  name: "Colombia",
  latitude: 4.57,
  longitude: -74.29,
  code3: "COL",
};

const countryWith = (fields: Partial<CountryFields>) =>
  new Country({ ...colombia, ...fields } as CountryFields);

describe("Country (TST-BACK-07)", () => {
  it("keeps its codes, its point and its trimmed name", () => {
    const country = countryWith({ name: "  Colombia " });

    expect(country.getCode()).toBe("CO");
    expect(country.getCode3()).toBe("COL");
    expect(country.getName()).toBe("Colombia");
    expect(country.getLatitude()).toBe(4.57);
    expect(country.getLongitude()).toBe(-74.29);
  });

  it.each(["", "C", "COL", "co", "Co", "1CO", "CO1", undefined])(
    "refuses the code %j",
    (code) => {
      expect(() => countryWith({ code })).toThrow(
        "Country code must be exactly 2 uppercase letters.",
      );
    },
  );

  it.each(["", "CO", "COLO", "col", "1COL", "COL1", undefined, null])(
    "refuses the code3 %j",
    (code3) => {
      expect(() => countryWith({ code3: code3 as string })).toThrow(
        "Country code3 must be exactly 3 uppercase letters.",
      );
    },
  );

  it.each(["", "   ", undefined])("refuses the name %j", (name) => {
    expect(() => countryWith({ name })).toThrow("Country name is required.");
  });

  it.each([-90, 90, 0])(
    "accepts the latitude %d, a pole or the equator",
    (latitude) => {
      expect(countryWith({ latitude }).getLatitude()).toBe(latitude);
    },
  );

  it.each([-90.0001, 90.0001, Number.NaN, "4.57"])(
    "refuses the latitude %j",
    (latitude) => {
      expect(() => countryWith({ latitude: latitude as number })).toThrow(
        "Latitude must be a valid number between -90 and 90.",
      );
    },
  );

  it.each([-180, 180, 0])(
    "accepts the longitude %d, on the date line or the meridian",
    (longitude) => {
      expect(countryWith({ longitude }).getLongitude()).toBe(longitude);
    },
  );

  it.each([-180.0001, 180.0001, Number.NaN, "-74.29"])(
    "refuses the longitude %j",
    (longitude) => {
      expect(() => countryWith({ longitude: longitude as number })).toThrow(
        "Longitude must be a valid number between -180 and 180.",
      );
    },
  );

  it("builds the same country from its builder, by either form", () => {
    const builder = Country.builder()
      .setCode("FR")
      .setCode3("FRA")
      .setName("France")
      .setLatitude(46.2)
      .setLongitude(2.21);
    const expected = {
      code: "FR",
      code3: "FRA",
      name: "France",
      latitude: 46.2,
      longitude: 2.21,
    };

    for (const country of [builder.build(), Country.build(builder)]) {
      expect({
        code: country.getCode(),
        code3: country.getCode3(),
        name: country.getName(),
        latitude: country.getLatitude(),
        longitude: country.getLongitude(),
      }).toEqual(expected);
    }
  });

  it("refuses a builder left without its three letters", () => {
    const builder = Country.builder()
      .setCode("FR")
      .setName("France")
      .setLatitude(46.2)
      .setLongitude(2.21);

    expect(() => builder.build()).toThrow(
      "Country code3 must be exactly 3 uppercase letters.",
    );
    expect(() => Country.build(builder)).toThrow(
      "Country code3 must be exactly 3 uppercase letters.",
    );
  });
});
