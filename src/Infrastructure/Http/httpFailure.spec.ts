import { describe, expect, it } from "vitest";
import { httpFailure, httpFailureMessage, httpStatus } from "./httpFailure.js";

const failed = (response: unknown) =>
  Object.assign(new Error("Request failed"), { response });

describe("httpStatus", () => {
  it("reads the status of the response", () => {
    expect(httpStatus(failed({ status: 404 }))).toBe(404);
    expect(httpStatus({ response: { status: 403 } })).toBe(403);
  });

  it("is undefined without a response", () => {
    expect(httpStatus(new Error("timeout"))).toBeUndefined();
    expect(httpStatus({ response: "text" })).toBeUndefined();
    expect(httpStatus(null)).toBeUndefined();
  });
});

describe("httpFailure (INF-08)", () => {
  it("gives the status and the message of the body, as text", () => {
    expect(
      httpFailure(
        failed({
          status: 422,
          data: { message: "Validation Failed", errors: [] },
          headers: { authorization: "token secret" },
        }),
      ),
    ).toBe("HTTP 422: Validation Failed");
  });

  it("falls back on the error message, then on a fixed text", () => {
    expect(httpFailure(failed({ status: 502, data: "<html>" }))).toBe(
      "HTTP 502: Request failed",
    );
    expect(httpFailure(failed({ data: "" }))).toBe("Request failed");
    expect(httpFailure("")).toBe("Unknown error");
  });

  it("keeps a long message short", () => {
    expect(
      httpFailure(failed({ status: 500, data: { message: "x".repeat(1000) } })),
    ).toHaveLength(300);
  });
});

describe("httpFailureMessage", () => {
  it("gives the message field of the body", () => {
    expect(httpFailureMessage(failed({ data: { message: "Not Found" } }))).toBe(
      "Not Found",
    );
  });

  it("falls back on the error message when the body has no text message", () => {
    expect(httpFailureMessage(failed({ data: { message: 3 } }))).toBe(
      "Request failed",
    );
    expect(httpFailureMessage("refused")).toBe("refused");
    expect(httpFailureMessage("")).toBe("Unknown error");
  });
});
