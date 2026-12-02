/** The hashed secrets of the guests (EV-146, SEC-14). */
export interface IGuestSecretRepository {
  /** The stored hash of the guest's secret; null when it has none. */
  secretHashOf(guestId: string): Promise<string | null>;
  /**
   * Keeps the hash for a guest that has none. False when one is already
   * kept, by another request: the secret given is then not the guest's.
   */
  keep(guestId: string, secretHash: string): Promise<boolean>;
  /** Records that the guest came back. */
  markUsed(guestId: string): Promise<void>;
}
