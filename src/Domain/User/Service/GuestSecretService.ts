import crypto from "node:crypto";
import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import {
  type GuestSignIn,
  hashGuestSecret,
  isGuestSecret,
  newGuestSecret,
} from "#src/Domain/User/Entity/GuestSecret.js";
import type { IGuestSecretRepository } from "#src/Domain/User/Repository/IGuestSecretRepository.js";

/** A guest and the secret it shows to come back. */
export interface GuestCredentials {
  id: string;
  secret: string;
}

/** Whether an identifier is the one of a registered account. */
type IsRegistered = (id: string) => Promise<boolean>;

/** Attempts to draw an identifier nobody holds yet. */
const NEW_GUEST_ATTEMPTS = 5;

/**
 * Which guest a browser signs in as (EV-146, SEC-14): the guest it kept,
 * when it shows the secret handed to it, or a new guest with a new secret.
 */
export class GuestSecretService {
  public constructor(
    private readonly secrets: IGuestSecretRepository,
    private readonly logger: ILogger,
  ) {}

  /** The guest kept by the browser, when it may come back; null otherwise. */
  public async returningGuest(
    shown: GuestSignIn | undefined,
    isRegistered: IsRegistered,
  ): Promise<GuestCredentials | null> {
    const guestId = shown?.guestId;
    if (!guestId) return null;
    // A registered account is never signed in as a guest
    if (await isRegistered(guestId)) return null;
    const secret = shown.guestSecret;
    const storedHash = await this.secrets.secretHashOf(guestId);
    if (storedHash) {
      if (!secret || !isGuestSecret(secret, storedHash)) {
        this.logger.info(
          "[GUEST] A kept guest came without its secret: a new guest is given (SEC-14)",
        );
        return null;
      }
      await this.secrets.markUsed(guestId);
      return { id: guestId, secret };
    }
    // A secret for a guest that has none was not handed by this service
    if (secret) return null;
    // A guest kept before the secrets (the library sends only the
    // identifier until EV-155): it receives its secret now, once
    const issued = newGuestSecret();
    const kept = await this.secrets.keep(guestId, hashGuestSecret(issued));
    return kept ? { id: guestId, secret: issued } : null;
  }

  /** Records a guest session renewal so active guests are not purged. */
  public async touch(guestId: string): Promise<void> {
    await this.secrets.markUsed(guestId);
  }

  /** A new guest, with its secret kept. */
  public async newGuest(isRegistered: IsRegistered): Promise<GuestCredentials> {
    for (let attempt = 0; attempt < NEW_GUEST_ATTEMPTS; attempt++) {
      const id = crypto.randomUUID();
      if (await isRegistered(id)) continue;
      const secret = newGuestSecret();
      if (await this.secrets.keep(id, hashGuestSecret(secret))) {
        return { id, secret };
      }
    }
    throw new DomainError(
      DomainErrorCodes.SYSTEM_ERROR,
      "Internal server error",
    );
  }
}
