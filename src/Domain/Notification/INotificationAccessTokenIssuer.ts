export interface NotificationAccessToken {
  /**
   * The token the notification service checks: RS256, signed with the
   * session private key (ADR-0126).
   */
  token: string;
  expiresAt: Date;
}

/**
 * Issues the short-lived token a signed-in user presents to the notification
 * service (ADR-0001, ADR-0126).
 */
export interface INotificationAccessTokenIssuer {
  issue(userId: string): Promise<NotificationAccessToken>;
}
