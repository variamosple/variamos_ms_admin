import express from "express";
import request from "supertest";
import logger from "#src/common/logger.js";
import { writeLogLine } from "#src/common/logOutput.js";
import { getRequestId, isValidRequestId } from "#src/common/requestContext.js";
import { REQUEST_ID_HEADER, requestIdMiddleware } from "./requestId.js";

const NGINX_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const UUID_ID = "550e8400-e29b-41d4-a716-446655440000";

const createApp = () => {
  const app = express();
  app.use(requestIdMiddleware());
  app.get("/trace", async (_req, res) => {
    await Promise.resolve();
    logger.info("trace-log");
    res.json({ requestId: getRequestId() });
  });
  return app;
};

describe("requestIdMiddleware", () => {
  beforeEach(() => {
    vi.mocked(writeLogLine).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([NGINX_ID, UUID_ID])(
    "preserves valid incoming X-Request-Id (%s), echoes it, and injects it into logs",
    async (id) => {
      const res = await request(createApp())
        .get("/trace")
        .set(REQUEST_ID_HEADER, id);

      expect(res.status).toBe(200);
      expect(res.headers["x-request-id"]).toBe(id);
      expect(res.body).toEqual({ requestId: id });
      const [stream, raw] = vi.mocked(writeLogLine).mock.calls[0] ?? [];
      expect(stream).toBe("stdout");
      const logged = JSON.parse(String(raw)) as Record<string, unknown>;
      expect(logged.requestId).toBe(id);
      expect(logged.msg).toBe("trace-log");
    },
  );

  it("generates a UUID when X-Request-Id is missing or invalid", async () => {
    const app = createApp();

    const missing = await request(app).get("/trace");
    const forged = await request(app)
      .get("/trace")
      .set(REQUEST_ID_HEADER, "bad id forged=1");

    expect(isValidRequestId(missing.headers["x-request-id"])).toBe(true);
    expect(missing.body.requestId).toBe(missing.headers["x-request-id"]);
    expect(isValidRequestId(forged.headers["x-request-id"])).toBe(true);
    expect(forged.headers["x-request-id"]).not.toBe("bad id forged=1");
  });

  it("isolates concurrent requests without cross-request leakage", async () => {
    const app = createApp();

    const [first, second] = await Promise.all([
      request(app).get("/trace").set(REQUEST_ID_HEADER, NGINX_ID),
      request(app).get("/trace").set(REQUEST_ID_HEADER, UUID_ID),
    ]);

    expect(first.body.requestId).toBe(NGINX_ID);
    expect(second.body.requestId).toBe(UUID_ID);
  });
});
