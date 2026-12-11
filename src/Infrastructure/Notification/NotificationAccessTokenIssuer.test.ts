// cspell:ignore OSSL
import { generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { initKeyStore, validateSession } from "@variamosple/variamos-security";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { mock } from "vitest-mock-extended";
import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  NOTIFICATION_TOKEN_AUDIENCE,
  NOTIFICATION_TOKEN_ISSUER,
  NOTIFICATION_TOKEN_KEY_ID,
  NOTIFICATION_TOKEN_UNAVAILABLE,
  NOTIFICATION_TOKEN_USE,
  NOTIFICATION_TOKEN_USE_HEADER,
  NotificationAccessTokenIssuer,
} from "./NotificationAccessTokenIssuer.js";

// The key of the former HS256 form, derived from the internal token
// (ADR-0001, removed by ADR-0126): a token must say nothing of it.
const INTERNAL_TOKEN = "shared-internal-token";
const formerDerivedKey = new Uint8Array(
  hkdfSync(
    "sha256",
    INTERNAL_TOKEN,
    "variamos-notifications",
    "user-access-token:v1",
    32,
  ),
);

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
  privateKeyPath?: string;
  logger?: ILogger;
  now?: () => Date;
}

const issuerWith = (setup: IssuerSetup = {}) =>
  new NotificationAccessTokenIssuer(
    { SESSION_PRIVATE_KEY_PATH: setup.privateKeyPath ?? privateKeyPath },
    setup.logger ?? mock<ILogger>(),
    { now: setup.now },
  );

// What variamos_ms_notifications checks (EV-152 lot 2, ADR-0126)
const SIGNED_FORM_CHECK = {
  issuer: NOTIFICATION_TOKEN_ISSUER,
  audience: NOTIFICATION_TOKEN_AUDIENCE,
  algorithms: ["RS256"],
  crit: { [NOTIFICATION_TOKEN_USE_HEADER]: true },
  requiredClaims: ["exp", "iat", "sub"],
};

describe("NotificationAccessTokenIssuer", () => {
  it("issues an RS256 token checked with the session public key and the notification audience", async () => {
    const { token } = await issuerWith().issue("user-42");

    const { payload, protectedHeader } = await jwtVerify(
      token,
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

  it("gives the token and its expiry only", async () => {
    const access = await issuerWith().issue("user-42");

    expect(Object.keys(access).sort((a, b) => a.localeCompare(b))).toEqual([
      "expiresAt",
      "token",
    ]);
  });

  it("expires after 15 minutes", async () => {
    const now = new Date("2026-10-16T12:00:00Z");
    const { token, expiresAt } = await issuerWith({ now: () => now }).issue(
      "user-42",
    );

    expect(expiresAt.toISOString()).toBe("2026-10-16T12:15:00.000Z");
    const { payload } = await jwtVerify(token, publicKey, {
      ...SIGNED_FORM_CHECK,
      currentDate: new Date("2026-10-16T12:14:59Z"),
    });
    expect(payload.iat).toBe(now.getTime() / 1000);
    expect(payload.exp).toBe(expiresAt.getTime() / 1000);
    await expect(
      jwtVerify(token, publicKey, {
        ...SIGNED_FORM_CHECK,
        currentDate: new Date("2026-10-16T12:15:01Z"),
      }),
    ).rejects.toThrow();
  });

  // NOT-01: the former form let anyone with a token test values of the
  // internal token offline
  it("is not signed with the key derived from the internal token, nor with the internal token", async () => {
    const { token } = await issuerWith().issue("user-42");

    expect(decodeProtectedHeader(token).alg).toBe("RS256");
    await expect(jwtVerify(token, formerDerivedKey)).rejects.toThrow();
    await expect(
      jwtVerify(token, new TextEncoder().encode(INTERNAL_TOKEN)),
    ).rejects.toThrow();
  });

  it("refuses to issue a token without a user id", async () => {
    await expect(issuerWith().issue("")).rejects.toThrow();
  });

  it("is refused by a check that does not know its critical header", async () => {
    const { token } = await issuerWith().issue("user-42");

    await expect(
      jwtVerify(token, publicKey, {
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
      const { token } = await issuerWith().issue("user-42");

      const session = await validateSession(token);

      expect(session.errorCode).toBe(401);
      expect(session.data).toBeUndefined();
    },
  );

  it("reads a key path relative to the working directory", async () => {
    const { token } = await issuerWith({
      privateKeyPath: relative(process.cwd(), privateKeyPath),
    }).issue("user-42");

    await expect(
      jwtVerify(token, publicKey, SIGNED_FORM_CHECK),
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
    "issues no token with %s, answers UNAVAILABLE and says so once",
    async (_case, keyPath, problem) => {
      const logger = mock<ILogger>();
      const path = keyPath();
      const issuer = issuerWith({ privateKeyPath: path, logger });
      const unavailable = {
        code: DomainErrorCodes.UNAVAILABLE,
        message: NOTIFICATION_TOKEN_UNAVAILABLE,
      };

      const first = issuer.issue("user-42");
      await expect(first).rejects.toBeInstanceOf(DomainError);
      await expect(first).rejects.toMatchObject(unavailable);
      await expect(issuer.issue("user-43")).rejects.toMatchObject(unavailable);

      expect(logger.err).toHaveBeenCalledTimes(1);
      const message = String(logger.err.mock.calls[0]?.[0]);
      expect(message).toContain(`(${problem})`);
      expect(message).toContain("no token is issued");
      expect(message).not.toContain(keyDir);
    },
  );
});
