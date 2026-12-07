// cspell:ignore OSSL
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { initKeyStore, validateSession } from "@variamosple/variamos-security";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { mock } from "vitest-mock-extended";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  deriveNotificationTokenKey,
  NOTIFICATION_TOKEN_AUDIENCE,
  NOTIFICATION_TOKEN_ISSUER,
  NOTIFICATION_TOKEN_KEY_ID,
  NOTIFICATION_TOKEN_USE,
  NOTIFICATION_TOKEN_USE_HEADER,
  NotificationAccessTokenIssuer,
} from "./NotificationAccessTokenIssuer.js";

const INTERNAL_TOKEN = "shared-internal-token";

// A key pair of these tests alone, also read by the real session check
const keyDir = mkdtempSync(join(tmpdir(), "notification-token-keys-"));
const privateKeyPath = join(keyDir, "private.pem");
const publicKeyPath = join(keyDir, "public.pem");
let publicKey: KeyObject;

const pem = (key: KeyObject, type: "pkcs8" | "spki") =>
  key.export({ type, format: "pem" }).toString();

beforeAll(async () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  publicKey = pair.publicKey;
  writeFileSync(privateKeyPath, pem(pair.privateKey, "pkcs8"));
  writeFileSync(publicKeyPath, pem(pair.publicKey, "spki"));
  vi.stubEnv("VARIAMOS_PRIVATE_KEY_PATH", privateKeyPath);
  vi.stubEnv("VARIAMOS_PUBLIC_KEY_PATH", publicKeyPath);
  await initKeyStore();
});

afterAll(() => {
  rmSync(keyDir, { recursive: true, force: true });
});

interface IssuerSetup {
  internalToken?: string;
  privateKeyPath?: string;
  logger?: ILogger;
  now?: () => Date;
}

const issuerWith = (setup: IssuerSetup = {}) =>
  new NotificationAccessTokenIssuer(
    {
      INTERNAL_TOKEN: setup.internalToken ?? INTERNAL_TOKEN,
      SESSION_PRIVATE_KEY_PATH: setup.privateKeyPath ?? privateKeyPath,
    },
    setup.logger ?? mock<ILogger>(),
    { now: setup.now },
  );

// What variamos_ms_notifications will check (EV-152 lot 2, ADR-0126)
const SIGNED_FORM_CHECK = {
  issuer: NOTIFICATION_TOKEN_ISSUER,
  audience: NOTIFICATION_TOKEN_AUDIENCE,
  algorithms: ["RS256"],
  crit: { [NOTIFICATION_TOKEN_USE_HEADER]: true },
  requiredClaims: ["exp", "iat", "sub"],
};

describe("deriveNotificationTokenKey", () => {
  // Same vector in variamos_ms_notifications: both services must derive the
  // same key, or no token can be verified.
  it("matches the key derivation shared with the notification service", () => {
    expect(
      Buffer.from(deriveNotificationTokenKey(INTERNAL_TOKEN)).toString("hex"),
    ).toBe("a141d7e250e89f6f00473e7948c2b8eb3780a0820e9f32c9513b70ca8e2d5058");
  });
});

describe("NotificationAccessTokenIssuer, HS256 form (token)", () => {
  it("issues an HS256 token for the user, checked with the derived key", async () => {
    const { token } = await issuerWith().issue("user-42");

    const { payload } = await jwtVerify(
      token,
      deriveNotificationTokenKey(INTERNAL_TOKEN),
      {
        issuer: NOTIFICATION_TOKEN_ISSUER,
        audience: NOTIFICATION_TOKEN_AUDIENCE,
        algorithms: ["HS256"],
      },
    );
    expect(payload.sub).toBe("user-42");
    expect(decodeProtectedHeader(token)).toEqual({ alg: "HS256", typ: "JWT" });
  });

  it("expires after 15 minutes, as the RS256 form", async () => {
    const now = new Date("2026-10-16T12:00:00Z");
    const { token, nextToken, expiresAt } = await issuerWith({
      now: () => now,
    }).issue("user-42");

    expect(expiresAt.toISOString()).toBe("2026-10-16T12:15:00.000Z");
    const { payload } = await jwtVerify(
      token,
      deriveNotificationTokenKey(INTERNAL_TOKEN),
      { currentDate: new Date("2026-10-16T12:14:59Z") },
    );
    expect(payload.exp).toBe(expiresAt.getTime() / 1000);
    await expect(
      jwtVerify(token, deriveNotificationTokenKey(INTERNAL_TOKEN), {
        currentDate: new Date("2026-10-16T12:15:01Z"),
      }),
    ).rejects.toThrow();
    const signed = await jwtVerify(String(nextToken), publicKey, {
      ...SIGNED_FORM_CHECK,
      currentDate: new Date("2026-10-16T12:14:59Z"),
    });
    expect(signed.payload.iat).toBe(payload.iat);
    expect(signed.payload.exp).toBe(payload.exp);
  });

  it("is refused with a key derived from another secret", async () => {
    const { token } = await issuerWith().issue("user-42");

    await expect(
      jwtVerify(token, deriveNotificationTokenKey("other-secret")),
    ).rejects.toThrow();
  });

  it("never signs with the internal token itself", async () => {
    const { token } = await issuerWith().issue("user-42");

    await expect(
      jwtVerify(token, new TextEncoder().encode(INTERNAL_TOKEN)),
    ).rejects.toThrow();
  });

  it("starts without an internal token but refuses to issue a token", async () => {
    await expect(
      issuerWith({ internalToken: "" }).issue("user-42"),
    ).rejects.toThrow("The notification internal token is not configured.");
  });

  it("refuses to issue a token without a user id", async () => {
    await expect(issuerWith().issue("")).rejects.toThrow();
  });
});

describe("NotificationAccessTokenIssuer, RS256 form (nextToken)", () => {
  it("is checked with the session public key and the notification audience", async () => {
    const { nextToken } = await issuerWith().issue("user-42");

    const { payload, protectedHeader } = await jwtVerify(
      String(nextToken),
      publicKey,
      SIGNED_FORM_CHECK,
    );
    expect(payload).toMatchObject({
      sub: "user-42",
      iss: "variamos_ms_admin",
      aud: "variamos_ms_notifications",
    });
    expect(Object.keys(payload).sort((a, b) => a.localeCompare(b))).toEqual([
      "aud",
      "exp",
      "iat",
      "iss",
      "sub",
    ]);
    expect(protectedHeader).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: NOTIFICATION_TOKEN_KEY_ID,
      crit: ["variamos_use"],
      variamos_use: NOTIFICATION_TOKEN_USE,
    });
  });

  it("is refused by a check that does not know its critical header", async () => {
    const { nextToken } = await issuerWith().issue("user-42");

    await expect(
      jwtVerify(String(nextToken), publicKey, {
        issuer: NOTIFICATION_TOKEN_ISSUER,
        audience: NOTIFICATION_TOKEN_AUDIENCE,
        algorithms: ["RS256"],
      }),
    ).rejects.toMatchObject({ code: "ERR_JOSE_NOT_SUPPORTED" });
  });

  it.each(["warn", "enforce"])(
    "is never taken for a session by variamos-security (%s)",
    async (mode) => {
      vi.stubEnv("VARIAMOS_JWT_CLAIMS_MODE", mode);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { nextToken } = await issuerWith().issue("user-42");

      const session = await validateSession(String(nextToken));

      expect(session.errorCode).toBe(401);
      expect(session.data).toBeUndefined();
    },
  );

  it("cannot be checked with the derived key, nor the HS256 form with the public key", async () => {
    const { token, nextToken } = await issuerWith().issue("user-42");

    await expect(
      jwtVerify(String(nextToken), deriveNotificationTokenKey(INTERNAL_TOKEN)),
    ).rejects.toThrow();
    await expect(jwtVerify(token, publicKey)).rejects.toThrow();
  });

  it("reads a key path relative to the working directory", async () => {
    const { nextToken } = await issuerWith({
      privateKeyPath: relative(process.cwd(), privateKeyPath),
    }).issue("user-42");

    await expect(
      jwtVerify(String(nextToken), publicKey, SIGNED_FORM_CHECK),
    ).resolves.toBeDefined();
  });
});

describe("NotificationAccessTokenIssuer, without a usable private key", () => {
  const writeKey = (name: string, key: KeyObject) => {
    const file = join(keyDir, name);
    writeFileSync(file, pem(key, "pkcs8"));
    return file;
  };

  it.each([
    ["no path", () => " ", "VARIAMOS_PRIVATE_KEY_PATH is not set"],
    ["a missing file", () => join(keyDir, "missing.pem"), "ENOENT"],
    [
      "a file that is not a key",
      () => {
        writeFileSync(join(keyDir, "garbage.pem"), "not a key");
        return join(keyDir, "garbage.pem");
      },
      "ERR_OSSL_UNSUPPORTED",
    ],
    [
      "a key that is not RSA",
      () =>
        writeKey(
          "ec.pem",
          generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey,
        ),
      "not an RSA key",
    ],
    [
      "an RSA key too short for RS256",
      () =>
        writeKey(
          "short.pem",
          generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey,
        ),
      "TypeError",
    ],
  ])(
    "gives the HS256 form alone with %s, and says so once",
    async (_case, keyPath, problem) => {
      const logger = mock<ILogger>();
      const path = keyPath();
      const issuer = issuerWith({ privateKeyPath: path, logger });

      const first = await issuer.issue("user-42");
      const second = await issuer.issue("user-43");

      expect(first.nextToken).toBeUndefined();
      expect(second.nextToken).toBeUndefined();
      await expect(
        jwtVerify(second.token, deriveNotificationTokenKey(INTERNAL_TOKEN)),
      ).resolves.toBeDefined();
      expect(logger.err).toHaveBeenCalledTimes(1);
      const message = String(logger.err.mock.calls[0]?.[0]);
      expect(message).toContain(`(${problem})`);
      expect(message).toContain("only the HS256 form is issued");
      expect(message).not.toContain(keyDir);
    },
  );
});
