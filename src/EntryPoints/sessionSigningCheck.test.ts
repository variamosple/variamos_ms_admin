import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJwt,
  initKeyStore,
  validateNamedAccount,
  validateToken,
} from "@variamosple/variamos-security";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkSecrets } from "#src/common/requiredSecrets.js";
import {
  checkSessionSigning,
  createSessionSigningCheck,
} from "./sessionSigningCheck.js";

describe("checkSessionSigning, with the keys of the service", () => {
  const keyDir = mkdtempSync(join(tmpdir(), "session-signing-"));

  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    writeFileSync(join(keyDir, "private.pem"), privateKey);
    writeFileSync(join(keyDir, "public.pem"), publicKey);
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", join(keyDir, "private.pem"));
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", join(keyDir, "public.pem"));
    await initKeyStore();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(keyDir, { recursive: true, force: true });
  });

  it("signs a session token and verifies it", async () => {
    await expect(checkSessionSigning()).resolves.toEqual({ ok: true });
  });

  it("accepts tokens signed with the previous RSA key during dual-key rotation without requiring the env var", async () => {
    const previous = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const prevPriv = join(keyDir, "prev-private.pem");
    const prevPub = join(keyDir, "prev-public.pem");
    writeFileSync(prevPriv, previous.privateKey);
    writeFileSync(prevPub, previous.publicKey);

    // Issue a token with the previous key pair.
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", prevPriv);
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", prevPub);
    vi.stubEnv("VARIAMOS_PREVIOUS_PUBLIC_KEY_PATH", "");
    vi.stubEnv("VARIAMOS_JWT_EXP_IN_SECONDS", "900");
    await initKeyStore();
    const previousNamedToken = await createJwt({
      id: "named-1",
      name: "Ada",
      user: "ada",
      email: "ada@example.test",
      roles: ["Administrator"],
      permissions: ["my-account::query"],
    });
    const previousGuestToken = await createJwt({
      id: "guest-1",
      name: "Guest",
      user: "Guest",
      email: "",
      roles: ["Guest"],
      permissions: [],
    });

    // Rotate to the primary key pair while keeping the previous public key.
    vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", join(keyDir, "private.pem"));
    vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", join(keyDir, "public.pem"));
    vi.stubEnv("VARIAMOS_PREVIOUS_PUBLIC_KEY_PATH", prevPub);
    await initKeyStore();

    await expect(checkSessionSigning()).resolves.toEqual({ ok: true });
    const verifiedPrevious = await validateToken(previousNamedToken);
    expect(verifiedPrevious.errorCode).toBeUndefined();
    expect(verifiedPrevious.data?.sub).toBe("named-1");

    // Named-account guard accepts the rotated named session and refuses Guest.
    const namedResult = await validateNamedAccount(previousNamedToken);
    expect(namedResult.errorCode).toBeUndefined();
    const guestResult = await validateNamedAccount(previousGuestToken);
    expect(guestResult.errorCode).toBe(403);

    // Production and development secret checks do not require VARIAMOS_PREVIOUS_PUBLIC_KEY_PATH.
    const baseProdEnv = {
      DB_HOST: "db",
      DB_USER: "vms_admin",
      DB_PASSWORD: "secret",
      DB_DATABASE: "VariamosDB",
      NOTIFICATION_INTERNAL_TOKEN: "a".repeat(32),
      VARIAMOS_PRIVATE_KEY_PATH: join(keyDir, "private.pem"),
      SMTP_USER: "mailer",
      SMTP_PASSWORD: "secret",
    };
    expect(checkSecrets(baseProdEnv, "production").errors).toEqual([]);
    expect(checkSecrets({}, "development").errors).toEqual([]);

    // Restore key store without previous public key for subsequent tests.
    vi.stubEnv("VARIAMOS_PREVIOUS_PUBLIC_KEY_PATH", "");
    await initKeyStore();
  });
});

describe("createSessionSigningCheck", () => {
  const signed = () => Promise.resolve("signed-token");

  it("fails when no token can be signed, as without a private key", async () => {
    const check = createSessionSigningCheck({
      // What variamos-security throws when the key store has no private key
      sign: () => Promise.reject(new Error("Error on jwt creation")),
      verify: vi.fn(),
    });
    await expect(check()).resolves.toEqual({
      ok: false,
      reason: "a session token cannot be signed (Error on jwt creation)",
    });
  });

  it("fails when its own token is refused, as with a public key of another pair", async () => {
    const check = createSessionSigningCheck({
      sign: signed,
      verify: () =>
        Promise.resolve({
          errorCode: 401,
          data: undefined,
        }),
    });
    await expect(check()).resolves.toEqual({
      ok: false,
      reason: expect.stringContaining("does not match the private key"),
    });
  });

  it("fails when the verified token names another account", async () => {
    const check = createSessionSigningCheck({
      sign: signed,
      verify: () => Promise.resolve({ data: { sub: "someone-else" } }),
    });
    await expect(check()).resolves.toMatchObject({ ok: false });
  });

  it("signs the probe account and verifies the token it signed", async () => {
    const sign = vi.fn(signed);
    const verify = vi.fn(() =>
      Promise.resolve({ data: { sub: "session-signing-check" } }),
    );
    const check = createSessionSigningCheck({ sign, verify });

    await expect(check()).resolves.toEqual({ ok: true });
    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({ id: "session-signing-check", permissions: [] }),
    );
    expect(verify).toHaveBeenCalledWith("signed-token");
  });
});
