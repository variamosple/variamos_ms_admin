/* cspell:disable */
import nodemailer from "nodemailer";
import logger from "#src/common/logger.js";
import { maskEmail } from "#src/common/maskEmail.js";
import type {
  IMailService,
  MailOutcome,
  NewDeviceSignIn,
} from "#src/Domain/Mail/IMailService.js";
import {
  type MAIL_RETRY,
  type MailDeliveryStatus,
  MailRetryQueue,
  type OutgoingMail,
} from "./MailRetryQueue.js";
import { mailText } from "./mailText.js";

/** "1 hour", "2 hours" or "30 minutes", for the reset e-mail. */
export function describeDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** Text placed in the HTML of a mail, never read as markup; & goes first. */
const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** The VariaMos frame of every e-mail: logo, signature and footer. */
function renderMail(content: string): string {
  const logoUrl =
    "https://app.variamos.com/variamos_admin/images/VariaMosLogo.png";
  return `
      <div style="background-color: #f8f9fa; padding: 40px 0; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #333;">
        <div style="max-width: 550px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 10px rgba(0,0,0,0.05); border: 1px solid #e9ecef;">
          
          <!-- Header (Logo / Title) -->
          <div style="background-color: #ffffff; padding: 30px; text-align: center; border-bottom: 1px solid #e9ecef;">
            <img src="${logoUrl}" alt="VariaMos Logo" style="max-height: 45px; display: block; margin: 0 auto;" />
            <p style="color: #6c757d; margin: 8px 0 0 0; font-size: 13px; font-weight: 500; letter-spacing: 0.5px;">Platform Admin Panel</p>
          </div>

          <!-- Main content -->
          <div style="padding: 40px 30px;">
${content}            <hr style="border: 0; border-top: 1px solid #e9ecef; margin: 30px 0;" />

            <!-- Signature -->
            <p style="font-size: 15px; line-height: 1.6; color: #495057; margin-bottom: 0;">
              Best regards,<br />
              <strong>The VariaMos Team</strong>
            </p>
          </div>

          <!-- Footer -->
          <div style="background-color: #f1f3f5; padding: 20px; text-align: center; border-top: 1px solid #e9ecef;">
            <p style="font-size: 12px; color: #868e96; margin: 0;">
              This is an automated email, please do not reply directly.
            </p>
            <p style="font-size: 12px; color: #868e96; margin: 5px 0 0 0;">
              &copy; ${new Date().getFullYear()} VariaMos Project. All rights reserved.
            </p>
          </div>

        </div>
      </div>
    `;
}

/**
 * The limits of a mail server that does not answer (ADM-N33). The defaults
 * of nodemailer waited 2 minutes for the connection and 10 minutes for an
 * answer, holding the request that sends the mail.
 */
const MAIL_TIMEOUTS = {
  connectionMs: 10_000,
  greetingMs: 10_000,
  socketMs: 20_000,
};

/** How the mails leave (EV-05), read by the composition root. */
export interface MailSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  /** Outside production, a mail without SMTP credentials is only logged. */
  production: boolean;
  /** MAIL_TIMEOUTS by default. */
  timeouts?: typeof MAIL_TIMEOUTS;
  /** MAIL_RETRY by default. */
  retry?: typeof MAIL_RETRY;
}

export class MailServiceImpl implements IMailService {
  private readonly transporter;

  private readonly retries: MailRetryQueue;

  public constructor(private readonly settings: MailSettings) {
    this.retries = new MailRetryQueue(
      (mail) => this.deliver(mail),
      settings.retry,
    );
    const timeouts = settings.timeouts ?? MAIL_TIMEOUTS;
    this.transporter = nodemailer.createTransport({
      host: settings.host,
      port: settings.port,
      secure: settings.port === 465, // true for port 465 (SSL), false for other ports (TLS/STARTTLS)
      // Never in clear text: a server that does not offer STARTTLS is refused
      // rather than sent the credentials and the reset links (EV-75 lot 3)
      requireTLS: true,
      tls: { minVersion: "TLSv1.2" },
      connectionTimeout: timeouts.connectionMs,
      greetingTimeout: timeouts.greetingMs,
      socketTimeout: timeouts.socketMs,
      auth:
        settings.user && settings.password
          ? { user: settings.user, pass: settings.password }
          : undefined,
    });
  }

  /**
   * Sends an email in HTML with its plain-text version. A failure is tried
   * again later (MailRetryQueue): false means "not sent yet", not "lost".
   */
  public async sendMail(
    to: string,
    subject: string,
    html: string,
  ): Promise<boolean> {
    return (await this.sendMailOutcome(to, subject, html)) === "sent";
  }

  /** Sends an email and says whether it left, waits in the queue, or is lost. */
  public async sendMailOutcome(
    to: string,
    subject: string,
    html: string,
  ): Promise<MailOutcome> {
    // If in development/testing mode and no SMTP credentials are provided, simulate the email sending
    if (
      !this.settings.production &&
      (!this.settings.user || !this.settings.password)
    ) {
      // The content is never logged: it may hold a password reset link
      logger.info(
        `[MAIL DEV ONLY] Simulated email to ${maskEmail(to)}, subject: ${subject}`,
      );
      return "sent";
    }

    const mail = { to, subject, html, text: mailText(html) };
    try {
      await this.deliver(mail);
      return "sent";
    } catch (error) {
      return this.retries.failed(mail, error) ? "queued" : "abandoned";
    }
  }

  /** The mails waiting for another attempt and those given up (/health). */
  public deliveryStatus(): MailDeliveryStatus {
    return this.retries.status();
  }

  /** At shutdown: the timers of the waiting mails stop. */
  public stopRetries(): void {
    this.retries.stop();
  }

  private async deliver(mail: OutgoingMail): Promise<void> {
    const info = await this.transporter.sendMail({
      from: this.settings.from,
      ...mail,
    });
    logger.info(
      `[MAIL] Email sent successfully to ${maskEmail(mail.to)}. MessageId: ${info.messageId}`,
    );
  }

  /**
   * Sends a password reset email containing the recovery link
   */
  public async sendPasswordResetMail(
    to: string,
    recoveryLink: string,
    validForMs: number,
  ): Promise<boolean> {
    const subject = "VariaMos - Password Recovery Request";
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">Hello,</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              You have requested to reset the password for your <strong>VariaMos</strong> account.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              Please click the button below to choose a new password. This secure link is valid for the next <strong>${describeDuration(validForMs)}</strong>:
            </p>

            <!-- Main action button -->
            <div style="text-align: center; margin: 35px 0;">
              <a href="${recoveryLink}" style="background-color: #0d6efd; color: #ffffff; padding: 14px 30px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 15px; display: inline-block; box-shadow: 0 2px 5px rgba(13, 110, 253, 0.2); transition: background-color 0.2s;">
                Reset Password
              </a>
            </div>

            <p style="font-size: 13px; line-height: 1.5; color: #6c757d;">
              If the button above does not work, you can copy and paste the following URL into your browser address bar:
              <br />
              <a href="${recoveryLink}" style="color: #0d6efd; word-break: break-all;">${recoveryLink}</a>
            </p>

`);
    return await this.sendMail(to, subject, html);
  }

  /**
   * Tells the owner that an administrator turned their second factor off
   */
  public async sendMfaResetMail(to: string): Promise<boolean> {
    const subject = "VariaMos - Two-factor authentication turned off";
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">Hello,</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              An administrator has turned off two-factor authentication on your <strong>VariaMos</strong> account. Your recovery codes no longer work.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              You can now sign in with your password alone, then turn two-factor authentication on again from <strong>My account</strong>.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              If you did not ask for this, change your password and contact the VariaMos team.
            </p>

`);
    return await this.sendMail(to, subject, html);
  }

  /**
   * Mails the code an account without a password gives to turn its second
   * factor on or off (AUTH-06)
   */
  public async sendMfaEmailCodeMail(
    to: string,
    code: string,
    step: "enrollment" | "disable",
    validForMs: number,
  ): Promise<MailOutcome> {
    const action = step === "enrollment" ? "turn on" : "turn off";
    const subject = "VariaMos - Your confirmation code";
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">Hello,</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              Use this code to ${action} two-factor authentication on your <strong>VariaMos</strong> account. It is valid for <strong>${describeDuration(validForMs)}</strong> and works once:
            </p>
            <p style="text-align: center; margin: 30px 0; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #212529;">${escapeHtml(code)}</p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              If you did not ask for it, you can ignore this email: your account has not changed. The request came from a session open on your account, so you may also want to sign out of the devices you do not use.
            </p>

`);
    return await this.sendMailOutcome(to, subject, html);
  }

  /**
   * Tells the owner of an address that someone tried to create an account
   * with it
   */
  public async sendExistingAccountMail(
    to: string,
    signInLink: string,
    forgotPasswordLink: string,
  ): Promise<boolean> {
    const subject = "VariaMos - Sign-up attempt with your address";
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">Hello,</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              Someone tried to create a <strong>VariaMos</strong> account with this email address. You already have an account, so no new account was created.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              If it was you, <a href="${signInLink}" style="color: #0d6efd;">sign in</a> with your account, or <a href="${forgotPasswordLink}" style="color: #0d6efd;">choose a new password</a> if you no longer remember it.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              If it was not you, you can ignore this email: your account has not changed.
            </p>

`);
    return await this.sendMail(to, subject, html);
  }

  /**
   * Sends a security alert to an account at the top of the role ladder
   */
  public async sendSecurityAlertMail(
    to: string,
    title: string,
    body: string,
  ): Promise<MailOutcome> {
    const subject = `VariaMos - Security alert: ${title}`;
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">${escapeHtml(title)}</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              ${escapeHtml(body)}
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              The details are in the activity journal of the <strong>VariaMos</strong> administration. You receive this alert because your account can manage permissions.
            </p>

`);
    return await this.sendMailOutcome(to, subject, html);
  }

  /**
   * Tells the owner that their account signed in from a device and an
   * address it had not used
   */
  public async sendNewDeviceMail(
    to: string,
    signIn: NewDeviceSignIn,
  ): Promise<boolean> {
    const subject = "VariaMos - New sign-in to your account";
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">New sign-in to your account</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              Your <strong>VariaMos</strong> account signed in on ${escapeHtml(signIn.when)}, from ${escapeHtml(signIn.browser)}, address ${escapeHtml(signIn.ip)}. This browser and this address had not been used on your account.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              If it was you, there is nothing to do. If it was not, change your password now from your account page, and tell an administrator.
            </p>

`);
    return await this.sendMail(to, subject, html);
  }

  /**
   * Tells an address of the monitoring alerts that a service is down or back
   */
  public async sendServiceAlertMail(
    to: string,
    title: string,
    body: string,
  ): Promise<MailOutcome> {
    const subject = `VariaMos - Service alert: ${title}`;
    const html = renderMail(`
            <h2 style="color: #212529; font-size: 20px; margin-top: 0; font-weight: 600;">${escapeHtml(title)}</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              ${escapeHtml(body)}
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #495057;">
              You receive this alert because your address is in the monitoring alerts of the <strong>VariaMos</strong> administration (configuration key monitoring.alerts.recipients).
            </p>

`);
    return await this.sendMailOutcome(to, subject, html);
  }
}
