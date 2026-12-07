/** A sign-in from a device and an address the account had not used. */
export interface NewDeviceSignIn {
  /** Date and time, in UTC. */
  when: string;
  /** A short name such as "Firefox on Linux". */
  browser: string;
  ip: string;
}

/**
 * What became of a mail (MET-19): sent, waiting for another attempt in the
 * retry queue, or given up. A queued mail is dealt with: sending it again
 * would reach the address twice once the server answers.
 */
export type MailOutcome = "sent" | "queued" | "abandoned";

export interface IMailService {
  sendPasswordResetMail(
    to: string,
    recoveryLink: string,
    validForMs: number,
  ): Promise<boolean>;
  /** Tells the owner that an administrator turned their second factor off. */
  sendMfaResetMail(to: string): Promise<boolean>;
  /**
   * Mails the code an account without a password gives to turn its second
   * factor on or off (AUTH-06). A queued mail still counts as sent.
   */
  sendMfaEmailCodeMail(
    to: string,
    code: string,
    step: "enrollment" | "disable",
    validForMs: number,
  ): Promise<MailOutcome>;
  /**
   * Tells the owner of an address that someone tried to create an account
   * with it, since the sign-up answer does not say so (UX-33).
   */
  sendExistingAccountMail(
    to: string,
    signInLink: string,
    forgotPasswordLink: string,
  ): Promise<boolean>;
  /** Sends a security alert to an account at the top of the role ladder. */
  sendSecurityAlertMail(
    to: string,
    title: string,
    body: string,
  ): Promise<MailOutcome>;
  /** Tells the owner that their account signed in from a new device. */
  sendNewDeviceMail(to: string, signIn: NewDeviceSignIn): Promise<boolean>;
  /** Tells an address of the monitoring alerts that a service is down or back. */
  sendServiceAlertMail(
    to: string,
    title: string,
    body: string,
  ): Promise<MailOutcome>;
}
