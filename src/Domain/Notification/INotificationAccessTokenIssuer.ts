export interface NotificationAccessToken {
  /** The token the notification service checks today (HS256, ADR-0001). */
  token: string;
  expiresAt: Date;
  /**
   * The same access in the form signed with the session private key
   * (RS256, ADR-0126), given beside `token` until the notification service
   * checks it. Absent when the key cannot be read: `token` still works.
   */
  nextToken?: string;
}

/**
 * Issues the short-lived token a signed-in user presents to the notification
 * service (ADR-0001, ADR-0126).
 */
export interface INotificationAccessTokenIssuer {
  issue(userId: string): Promise<NotificationAccessToken>;
}
