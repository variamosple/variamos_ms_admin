import { likeOf } from "./likeOf.js";

describe("likeOf (INF-07)", () => {
  it.each([
    ["ana", "%ana%"],
    ["user_role", "%user\\_role%"],
    ["100%", "%100\\%%"],
    ["a\\b", "%a\\\\b%"],
  ])("finds %j anywhere, read literally", (typed, pattern) => {
    expect(likeOf(typed)).toBe(pattern);
  });
});
