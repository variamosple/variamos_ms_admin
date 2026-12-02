import { Router } from "express";
import request from "supertest";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { createServer } from "./server.js";

/**
 * A form body and the origin "null" are read on the Google callback only
 * (AUTH-08, FRS-22): Google posts its sign-in as a form, sometimes from a
 * page that gives no origin.
 */
describe("createServer form bodies and the origin null", () => {
  const routes = Router();
  const echo = Router();
  echo.all("/{*path}", (req, res) => {
    res.json({ body: req.body ?? null });
  });
  routes.use("/", echo);
  const app = createServer(routes);
  const form = "credential=abc&g_csrf_token=xyz";

  it("reads a form posted to the Google callback", async () => {
    const res = await request(app)
      .post("/auth/google/callback")
      .type("form")
      .send(form);

    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ credential: "abc", g_csrf_token: "xyz" });
  });

  it.each(["/auth/sign-in", "/auth/logout", "/auth/redirects", "/bugs"])(
    "refuses a form posted to %s with 415",
    async (path) => {
      const res = await request(app).post(path).type("form").send(form);

      expect(res.status).toBe(415);
      expect(res.body).toEqual({
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: "Send the request body as JSON.",
      });
    },
  );

  it("still reads JSON and multipart bodies elsewhere", async () => {
    const json = await request(app)
      .post("/auth/sign-in")
      .send({ email: "someone@example.com" });
    const multipart = await request(app).post("/bugs").field("title", "A bug");

    expect(json.status).toBe(200);
    expect(json.body.body).toEqual({ email: "someone@example.com" });
    // Read by multer on its own route, not here
    expect(multipart.status).toBe(200);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)(
    "refuses a %s from the origin null with 403",
    async (method) => {
      const res = await request(app)
        [method.toLowerCase() as "post"]("/auth/logout")
        .set("Origin", "null")
        .send({});

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        errorCode: DomainErrorCodes.FORBIDDEN,
        message: "Origin not allowed.",
      });
    },
  );

  it("serves a read from the origin null, without CORS headers", async () => {
    const res = await request(app)
      .get("/auth/session-info")
      .set("Origin", "null");

    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("lets Google post its form from the origin null", async () => {
    const res = await request(app)
      .post("/auth/google/callback")
      .set("Origin", "null")
      .type("form")
      .send(form);

    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ credential: "abc", g_csrf_token: "xyz" });
  });

  it("does not read a form on a path that only starts like the callback", async () => {
    const res = await request(app)
      .post("/auth/google/callback-other")
      .type("form")
      .send(form);

    expect(res.status).toBe(415);
  });
});
