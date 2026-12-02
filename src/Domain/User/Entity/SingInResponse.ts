export interface SingInResponse {
  id?: string;
  redirect?: string;
  /** The password was right; the code of the second factor is expected. */
  mfaRequired?: boolean;
  /** Days the user may choose not to be asked again; 0 when off. */
  trustedDeviceDays?: number;
  /**
   * The secret of a guest, to show with its identifier at the next guest
   * sign-in (EV-146, SEC-14).
   */
  guestSecret?: string;
}
