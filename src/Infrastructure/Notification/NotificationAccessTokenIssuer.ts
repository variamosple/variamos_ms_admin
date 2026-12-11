import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SignJWT } from "jose";
import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type {
  INotificationAccessTokenIssuer,
  NotificationAccessToken,
} from "#src/Domain/Notification/INotificationAccessTokenIssuer.js";

// Shared with variamos_ms_notifications, which checks the tokens (ADR-0001,
// ADR-0126). Changing one value breaks every token.
export const NOTIFICATION_TOKEN_ISSUER = "variamos_ms_admin";
export const NOTIFICATION_TOKEN_AUDIENCE = "variamos_ms_notifications";

// Signed with the session private key (ADR-0126). The key id is the one
// variamos-security gives the session tokens: it is the same key. The
// critical header makes every session check refuse the token, whatever its
// version or claims mode: a verifier that does not know `variamos_use` must
// reject it (RFC 7515).
const NOTIFICATION_TOKEN_ALGORITHM = "RS256";
export const NOTIFICATION_TOKEN_KEY_ID = "private-signing-key";
export const NOTIFICATION_TOKEN_USE_HEADER = "variamos_use";
export const NOTIFICATION_TOKEN_USE = "notifications";

const NOTIFICATION_TOKEN_TTL_SECONDS = 15 * 60;

/** What the user reads when no token can be signed: no key, no path. */
export const NOTIFICATION_TOKEN_UNAVAILABLE =
  "Notifications are unavailable for now.";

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

/** Where the key comes from: the NOTIFICATION section of EnvVars. */
interface NotificationTokenKey {
  /** VARIAMOS_PRIVATE_KEY_PATH, the file of the session private key. */
  SESSION_PRIVATE_KEY_PATH: string;
}

/** Lifetime and clock of the tokens: the defaults, except in tests. */
interface NotificationTokenTiming {
  ttlSeconds?: number;
  now?: () => Date;
}

/**
 * Issues the access token of the notification service, signed in RS256
 * with the session private key (ADR-0126). The service holds the public
 * key only: it cannot make a token, and a token says nothing of any secret
 * the two services share (NOT-01).
 */
export class NotificationAccessTokenIssuer
  implements INotificationAccessTokenIssuer
{
  private privateKey: KeyObject | null = null;
  private privateKeyRefused = false;
  private readonly privateKeyPath: string;
  private readonly ttlSeconds: number;
  private readonly now: () => Date;

  // The key is read on first use, not at start-up: a missing one must only
  // disable this route, never stop the whole service.
  public constructor(
    key: NotificationTokenKey,
    private readonly logger: ILogger,
    timing: NotificationTokenTiming = {},
  ) {
    this.privateKeyPath = key.SESSION_PRIVATE_KEY_PATH;
    this.ttlSeconds = timing.ttlSeconds ?? NOTIFICATION_TOKEN_TTL_SECONDS;
    this.now = timing.now ?? (() => new Date());
  }

  /**
   * A token for the user. When the key cannot sign, an UNAVAILABLE error
   * (503): the bell then stays without live updates.
   */
  public async issue(userId: string): Promise<NotificationAccessToken> {
    if (!userId) {
      throw new Error("A user id is required to issue a notification token.");
    }
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    const expiresAtSeconds = issuedAt + this.ttlSeconds;
    const token = await this.sign(
      new SignJWT({})
        .setSubject(userId)
        .setIssuer(NOTIFICATION_TOKEN_ISSUER)
        .setAudience(NOTIFICATION_TOKEN_AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAtSeconds),
    );
    return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
  }

  /**
   * A key that cannot be read, is not RSA or is refused by jose is logged
   * once, by an error code or name, never its content or its path; every
   * request then gets UNAVAILABLE until the service restarts.
   */
  private async sign(claims: SignJWT): Promise<string> {
    if (this.privateKeyRefused) throw this.unavailable();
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
        `Notification access tokens: the session private key cannot sign (${keyProblem(error)}); no token is issued`,
      );
      throw this.unavailable();
    }
  }

  private unavailable(): DomainError {
    return new DomainError(
      DomainErrorCodes.UNAVAILABLE,
      NOTIFICATION_TOKEN_UNAVAILABLE,
    );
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
