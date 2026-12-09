import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";

/**
 * For each account, the time before which its sessions are refused (EV-163,
 * ADR-0139): table user_session_cutoff. Times are in whole seconds since
 * the epoch, as auth_time and iat in a session token.
 */
export interface ISessionCutoffRepository {
  /**
   * Ends every session of the account signed in before `atSeconds`. A later
   * cutoff already kept stays: a cutoff never moves back.
   */
  cutAll(
    userId: string,
    atSeconds: number,
    scope?: TransactionScope,
  ): Promise<void>;
  /** The cutoff of the account; null when its sessions were never cut. */
  cutoffOf(userId: string): Promise<number | null>;
}
