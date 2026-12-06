import { createPrivateKey, hkdfSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SignJWT } from "jose";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type {
  INotificationAccessTokenIssuer,
  NotificationAccessToken,
} from "#src/Domain/Notification/INotificationAccessTokenIssuer.js";

// Shared with variamos_ms_notifications, which checks the tokens (ADR-0001,
// ADR-0126). Changing one value breaks every token.
export const NOTIFICATION_TOKEN_ISSUER = "variamos_ms_admin";
export const NOTIFICATION_TOKEN_AUDIENCE = "variamos_ms_notifications";
const KEY_SALT = "variamos-notifications";
const KEY_INFO = "user-access-token:v1";

// Signed form (ADR-0126). The key id is the one variamos-security gives
// the session tokens: it is the same key. The critical header makes every
// session check refuse the token, whatever its version or claims mode: a
// verifier that does not know `variamos_use` must reject it (RFC 7515).
const NOTIFICATION_TOKEN_ALGORITHM = "RS256";
export const NOTIFICATION_TOKEN_KEY_ID = "private-signing-key";
export const NOTIFICATION_TOKEN_USE_HEADER = "variamos_use";
export const NOTIFICATION_TOKEN_USE = "notifications";

const NOTIFICATION_TOKEN_TTL_SECONDS = 15 * 60;

/**
 * Signing key derived from the internal token both services already share:
 * the internal token itself never signs anything.
 */
export function deriveNotificationTokenKey(internalToken: string): Uint8Array {
  if (!internalToken) {
    throw new Error("The notification internal token is not configured.");
  }
  return new Uint8Array(
    hkdfSync("sha256", internalToken, KEY_SALT, KEY_INFO, 32),
  );
}

/** A key refused by this issuer, with a reason that names no value. */
class KeyProblem extends Error {}

/** Why a key cannot sign: a code or a name, never the key or its path. */
const keyProblem = (error: unknown): string => {
  if (error instanceof KeyProblem) return error.message;
  if (error instanceof Error) {
    return "code" in error && typeof error.code === "string"
      ? error.code
      : error.name;
  }
  return "unknown error";
};

/** Where the two keys come from: the NOTIFICATION section of EnvVars. */
interface NotificationTokenKeys {
  /** NOTIFICATION_INTERNAL_TOKEN, from which the HS256 key is derived. */
  INTERNAL_TOKEN: string;
  /** VARIAMOS_PRIVATE_KEY_PATH, the file of the session private key. */
  SESSION_PRIVATE_KEY_PATH: string;
}

/** Lifetime and clock of the tokens: the defaults, except in tests. */
interface NotificationTokenTiming {
  ttlSeconds?: number;
  now?: () => Date;
}

/**
 * Issues both forms of the access token while the notification service
 * moves from the first to the second (ADR-0126): `token`, HS256 with the
 * key derived from the internal token, which the service checks today, and
 * `nextToken`, RS256 with the session private key. Both carry the same
 * claims and times.
 */
export class NotificationAccessTokenIssuer
  implements INotificationAccessTokenIssuer
{
  private derivedKey: Uint8Array | null = null;
  private privateKey: KeyObject | null = null;
  private privateKeyRefused = false;
  private readonly internalToken: string;
  private readonly privateKeyPath: string;
  private readonly ttlSeconds: number;
  private readonly now: () => Date;

  // The keys are read on first use, not at start-up: a missing one must
  // only disable this route, never stop the whole service.
  public constructor(
    keys: NotificationTokenKeys,
    private readonly logger: ILogger,
    timing: NotificationTokenTiming = {},
  ) {
    this.internalToken = keys.INTERNAL_TOKEN;
    this.privateKeyPath = keys.SESSION_PRIVATE_KEY_PATH;
    this.ttlSeconds = timing.ttlSeconds ?? NOTIFICATION_TOKEN_TTL_SECONDS;
    this.now = timing.now ?? (() => new Date());
  }

  public async issue(userId: string): Promise<NotificationAccessToken> {
    if (!userId) {
      throw new Error("A user id is required to issue a notification token.");
    }
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    const expiresAtSeconds = issuedAt + this.ttlSeconds;
    const claims = () =>
      new SignJWT({})
        .setSubject(userId)
        .setIssuer(NOTIFICATION_TOKEN_ISSUER)
        .setAudience(NOTIFICATION_TOKEN_AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAtSeconds);

    const token = await claims()
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(this.derivedSigningKey());
    const accessToken: NotificationAccessToken = {
      token,
      expiresAt: new Date(expiresAtSeconds * 1000),
    };

    const nextToken = await this.signedForm(claims());
    if (nextToken) accessToken.nextToken = nextToken;
    return accessToken;
  }

  private derivedSigningKey(): Uint8Array {
    this.derivedKey ??= deriveNotificationTokenKey(this.internalToken);
    return this.derivedKey;
  }

  /**
   * The RS256 form, or null when it cannot be signed. A key that cannot be
   * read, is not RSA or is refused by jose is logged once, by an error code
   * or name, never its content; `token` alone is then given until the
   * service restarts.
   */
  private async signedForm(claims: SignJWT): Promise<string | null> {
    if (this.privateKeyRefused) return null;
    try {
      this.privateKey ??= this.readPrivateKey();
      return await claims
        .setProtectedHeader({
          alg: NOTIFICATION_TOKEN_ALGORITHM,
          typ: "JWT",
          kid: NOTIFICATION_TOKEN_KEY_ID,
          crit: [NOTIFICATION_TOKEN_USE_HEADER],
          [NOTIFICATION_TOKEN_USE_HEADER]: NOTIFICATION_TOKEN_USE,
        })
        .sign(this.privateKey, {
          crit: { [NOTIFICATION_TOKEN_USE_HEADER]: true },
        });
    } catch (error) {
      this.privateKeyRefused = true;
      this.logger.err(
        `Notification access tokens: the session private key cannot sign (${keyProblem(error)}); only the HS256 form is issued`,
      );
      return null;
    }
  }

  /** From the same file, read the same way, as variamos-security. */
  private readPrivateKey(): KeyObject {
    const keyPath = this.privateKeyPath.trim();
    if (!keyPath) throw new KeyProblem("VARIAMOS_PRIVATE_KEY_PATH is not set");
    const key = createPrivateKey(
      readFileSync(path.resolve(process.cwd(), keyPath), "utf8"),
    );
    if (key.asymmetricKeyType !== "rsa") throw new KeyProblem("not an RSA key");
    return key;
  }
}
