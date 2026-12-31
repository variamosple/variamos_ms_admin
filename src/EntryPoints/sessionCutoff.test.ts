import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJwt,
  initKeyStore,
  type SessionUser,
  validateToken,
} from "@variamosple/variamos-security";
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renewableSession } from "./renewableSession.js";
import { sessionCutoff, validateRequestToken } from "./sessionCutoff.js";

vi.mock("@variamosple/variamos-security", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@variamosple/variamos-security")>();
  return {
    ...actual,
    validateToken: vi.fn(actual.validateToken),
  };
});

const user: SessionUser = {
  id: "user-1",
  name: "Ada Lovelace",
  user: "ada",
  email: "ada@example.com",
  roles: ["User"],
  permissions: ["my-account::query"],
};

describe("sessionCutoff verified JWT sharing", () => {
  let keyDir: string;

  beforeAll(async () => {
    keyDir = mkdtempSync(join(tmpdir(), "session-cutoff-share-"));
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    writeFileSync(join(keyDir, "private.pem"), privateKey);
    writeFileSync(join(keyDir, "public.pem"), publicKey);
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", join(keyDir, "private.pem"));
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", join(keyDir, "public.pem"));
    vi.stubEnv("VARIAMOS_JWT_EXP_IN_SECONDS", "900");
    await initKeyStore();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(keyDir, { recursive: true, force: true });
  });

  it("reuses the RS256 verification across sessionCutoff and downstream handlers", async () => {
    vi.mocked(validateToken).mockClear();
    const token = (await createJwt(user)) as string;

    const app = express();
    app.use(cookieParser());
    app.use(sessionCutoff({ cutoffOf: async () => null }));
    app.get("/renewable", renewableSession(60_000), async (req, res) => {
      const again = await validateRequestToken(req, token);
      res.json({ user: req.user?.id, sub: again.data?.sub });
    });

    const response = await request(app)
      .get("/renewable")
      .set("Cookie", `authToken=${token}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ user: "user-1", sub: "user-1" });
    expect(validateToken).toHaveBeenCalledTimes(1);
  });

  it("forgets a cut token so downstream handlers never reuse it", async () => {
    const token = (await createJwt(user)) as string;
    const futureCutoff = Math.floor(Date.now() / 1000) + 60;

    const app = express();
    app.use(cookieParser());
    app.use(sessionCutoff({ cutoffOf: async () => futureCutoff }));
    app.get("/renewable", renewableSession(60_000), (_req, res) => {
      res.json({ ok: true });
    });

    const response = await request(app)
      .get("/renewable")
      .set("Cookie", `authToken=${token}`);

    expect(response.status).toBe(401);
    expect(response.body.data).toEqual({ reason: "session-ended" });
  });
});
