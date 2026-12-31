import {
  getRequestId,
  isValidRequestId,
  requestIdHeaders,
  resolveRequestId,
  runWithRequestId,
} from "./requestContext.js";

const NGINX_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const UUID_ID = "550e8400-e29b-41d4-a716-446655440000";

describe("requestContext", () => {
  it("accepts nginx 32-hex IDs and lowercase UUIDs", () => {
    expect(isValidRequestId(NGINX_ID)).toBe(true);
    expect(isValidRequestId(UUID_ID)).toBe(true);
    expect(resolveRequestId(NGINX_ID)).toBe(NGINX_ID);
    expect(resolveRequestId(UUID_ID)).toBe(UUID_ID);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["too short", "0f1e2d3c"],
    ["uppercase", "0F1E2D3C4B5A69788796A5B4C3D2E1F0"],
    ["forged suffix", `${NGINX_ID} forged=1`],
    ["newline injection", `${NGINX_ID}\nlevel=info`],
  ])("rejects %s and generates a fresh UUID", (_label, input) => {
    expect(isValidRequestId(input)).toBe(false);
    const resolved = resolveRequestId(input);
    expect(isValidRequestId(resolved)).toBe(true);
    expect(resolved).not.toBe(input);
  });

  it("propagates requestId across async boundaries and isolates outside callers", async () => {
    expect(getRequestId()).toBeUndefined();
    expect(requestIdHeaders()).toEqual({});

    const observed = await runWithRequestId(NGINX_ID, async () => {
      await Promise.resolve();
      return { id: getRequestId(), headers: requestIdHeaders() };
    });

    expect(observed).toEqual({
      id: NGINX_ID,
      headers: { "x-request-id": NGINX_ID },
    });
    expect(getRequestId()).toBeUndefined();
    expect(requestIdHeaders()).toEqual({});
  });
});
