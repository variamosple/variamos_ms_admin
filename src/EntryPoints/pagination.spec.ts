import { pageOf, wholeNumber } from "./pagination.js";

describe("the page of a list route (INF-01)", () => {
  it("serves the first page of the route size when none is asked", () => {
    expect(pageOf({}, 10)).toEqual({ pageNumber: 1, pageSize: 10 });
    expect(pageOf({ pageNumber: "", pageSize: "" }, 50)).toEqual({
      pageNumber: 1,
      pageSize: 50,
    });
  });

  it("serves the page asked, up to 100 rows and page 10,000", () => {
    expect(pageOf({ pageNumber: "3", pageSize: "100" }, 10)).toEqual({
      pageNumber: 3,
      pageSize: 100,
    });
    expect(pageOf({ pageNumber: "10000", pageSize: "10" }, 10)).toEqual({
      pageNumber: 10_000,
      pageSize: 10,
    });
  });

  it.each([
    ["a size over 100", { pageSize: "101" }],
    ["a huge size", { pageSize: "100000" }],
    ["a size of zero", { pageSize: "0" }],
    ["a negative page", { pageNumber: "-1" }],
    ["a page above the 10,000 bound", { pageNumber: "10001" }],
    ["a fraction", { pageSize: "2.5" }],
    ["a word", { pageNumber: "first" }],
    ["a repeated value", { pageSize: ["10", "20"] }],
    ["a page past the safe integers", { pageNumber: "9007199254740993" }],
  ])("refuses %s", (_name, query) => {
    expect(pageOf(query, 10)).toBeNull();
  });
});

describe("a bounded whole number of the query string (MET-16)", () => {
  it("reads a whole number from 1 to the bound", () => {
    expect(wholeNumber(undefined, 30, 30)).toBe(30);
    expect(wholeNumber("1", 30, 30)).toBe(1);
    expect(wholeNumber("30", 30, 30)).toBe(30);
  });

  it.each(["0", "31", "1e1", " ", "NaN"])("refuses %j", (value) => {
    expect(wholeNumber(value, 30, 30)).toBeNull();
  });
});
