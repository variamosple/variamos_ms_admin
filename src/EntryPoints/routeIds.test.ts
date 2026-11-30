import express from "express";
import supertest from "supertest";
import { refuseId, toId, toUserId } from "./routeIds.js";

const ID = "0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3c90";

describe("routeIds", () => {
  it.each([
    ["5", 5],
    [7, 7],
    ["000000000000012", 12],
    ["999999999999999", 999_999_999_999_999],
  ])("toId(%j) reads %s", (value, expected) => {
    expect(toId(value)).toBe(expected);
  });

  // EV-144 lot 1 (AUTH-01): Number() and parseInt() read these as integers,
  // or as another integer than the one the guard would check
  it.each([
    "3.5",
    "3e1",
    "0x10",
    "+3",
    " 3",
    "3 ",
    "1_000",
    "",
    "0",
    "-1",
    "1234567890123456",
  ])("toId(%j) refuses it", (value) => {
    expect(toId(value)).toBeNull();
  });

  it.each([
    [0],
    [-1],
    [1.5],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [2 ** 53],
    [undefined],
    [null],
    [["3"]],
    [{}],
  ])("toId(%j) refuses a value that is not a positive integer", (value) => {
    expect(toId(value)).toBeNull();
  });

  it("toUserId keeps an account id in lower case", () => {
    expect(toUserId(ID)).toBe(ID);
  });

  // EV-144 lot 1 (AUTH-02): the database reads capitals as the same uuid,
  // the guard compared text; both now get the lower-case form
  it("toUserId puts an account id in capitals in lower case", () => {
    expect(toUserId(ID.toUpperCase())).toBe(ID);
  });

  it.each([
    [`{${ID}}`],
    [ID.replaceAll("-", "")],
    [`${ID} `],
    [`${ID}0`],
    ["0b7c4a52-1f3e-4d6a-9c2b-8e5f7a1d3cxz"],
    ["u-1"],
    [""],
    [[ID]],
    [undefined],
    [42],
  ])("toUserId(%j) refuses what is not a uuid", (value) => {
    expect(toUserId(value)).toBeNull();
  });

  it("refuseId answers 400 INVALID_INPUT naming the id", async () => {
    const app = express();
    app.get("/", (_req, res) => refuseId(res, "tx-1", "roleId"));

    const response = await supertest(app).get("/");

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      transactionId: "tx-1",
      errorCode: "INVALID_INPUT",
      message: "roleId is not a valid id.",
    });
  });
});
