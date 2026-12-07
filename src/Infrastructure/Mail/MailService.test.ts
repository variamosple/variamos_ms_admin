import nodemailer from "nodemailer";
import logger from "#src/common/logger.js";
import { describeDuration, MailServiceImpl } from "./MailService.js";

// No SMTP credentials outside production: the mail is only simulated
const settings = {
  host: "smtp.example.com",
  port: 587,
  user: "",
  password: "",
  from: '"VariaMos" <noreply@example.com>',
  production: false,
};

describe("MailServiceImpl logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a simulated mail without its content or full address", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    const service = new MailServiceImpl(settings);

    const sent = await service.sendMail(
      "alice@example.com",
      "Password reset",
      '<a href="https://app.example.com/reset?token=reset-token-value">Reset</a>',
    );

    expect(sent).toBe(true);
    const logged = JSON.stringify(infoSpy.mock.calls);
    expect(logged).toContain("a***@example.com");
    expect(logged).toContain("Password reset");
    expect(logged).not.toContain("alice@example.com");
    expect(logged).not.toContain("reset-token-value");
  });
});

describe("MailServiceImpl messages", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("frames the reset link with the VariaMos logo and signature", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMail").mockResolvedValue(true);

    await service.sendPasswordResetMail(
      "alice@example.com",
      "https://app.example.com/reset?token=abc",
      60 * 60 * 1000,
    );

    const [to, subject, html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("alice@example.com");
    expect(subject).toBe("VariaMos - Password Recovery Request");
    expect(html).toContain('href="https://app.example.com/reset?token=abc"');
    expect(html).toContain("valid for the next <strong>1 hour</strong>");
    expect(html).toContain("VariaMosLogo.png");
    expect(html).toContain("The VariaMos Team");
  });

  it("tells the owner that their second factor was turned off", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMail").mockResolvedValue(true);

    await expect(service.sendMfaResetMail("bea@example.com")).resolves.toBe(
      true,
    );

    const [to, subject, html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("bea@example.com");
    expect(subject).toBe("VariaMos - Two-factor authentication turned off");
    expect(html).toContain("turned off two-factor authentication");
    expect(html).toContain("The VariaMos Team");
  });

  it.each([
    ["enrollment", "turn on"],
    ["disable", "turn off"],
  ] as const)(
    "mails the %s code of an account without a password",
    async (step, action) => {
      const service = new MailServiceImpl(settings);
      const send = vi
        .spyOn(service, "sendMailOutcome")
        .mockResolvedValue("queued");

      await expect(
        service.sendMfaEmailCodeMail(
          "dan@example.test",
          "01234567",
          step,
          600_000,
        ),
      ).resolves.toBe("queued");

      const [to, subject, html] = send.mock.calls[0] as [
        string,
        string,
        string,
      ];
      expect(to).toBe("dan@example.test");
      expect(subject).toBe("VariaMos - Your confirmation code");
      expect(html).toContain(
        `Use this code to ${action} two-factor authentication`,
      );
      expect(html).toContain(">01234567</p>");
      expect(html).toContain("<strong>10 minutes</strong>");
    },
  );

  it("points the owner of an address to sign-in and recovery", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMail").mockResolvedValue(true);

    await service.sendExistingAccountMail(
      "cleo@example.com",
      "https://app.example.com/#/login",
      "https://app.example.com/#/forgot-password",
    );

    const [to, , html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("cleo@example.com");
    expect(html).toContain('href="https://app.example.com/#/login"');
    expect(html).toContain('href="https://app.example.com/#/forgot-password"');
  });

  it("sends a security alert whose text is never read as markup", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMailOutcome").mockResolvedValue("sent");

    await service.sendSecurityAlertMail(
      "dana@example.com",
      "Repeated failed sign-ins",
      '10 failed sign-ins for address <script>"x"</script>.',
    );

    const [to, subject, html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("dana@example.com");
    expect(subject).toBe("VariaMos - Security alert: Repeated failed sign-ins");
    expect(html).toContain("&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("tells the owner of a sign-in from a new browser, escaping each value", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMail").mockResolvedValue(true);

    await service.sendNewDeviceMail("ana@example.com", {
      when: "2026-11-17 21:05 UTC",
      browser: "Firefox on Linux",
      ip: "<b>203.0.113.7</b>",
    });

    const [to, subject, html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("ana@example.com");
    expect(subject).toBe("VariaMos - New sign-in to your account");
    expect(html).toContain("2026-11-17 21:05 UTC");
    expect(html).toContain("Firefox on Linux");
    expect(html).toContain("&lt;b&gt;203.0.113.7&lt;/b&gt;");
    expect(html).toContain("change your password");
  });

  it("sends a service alert that names the key holding the address", async () => {
    const service = new MailServiceImpl(settings);
    const send = vi.spyOn(service, "sendMailOutcome").mockResolvedValue("sent");

    await service.sendServiceAlertMail(
      "ops@example.com",
      "variamos_ms_languages is down",
      "Last reason: <b>502</b>.",
    );

    const [to, subject, html] = send.mock.calls[0] as [string, string, string];
    expect(to).toBe("ops@example.com");
    expect(subject).toBe(
      "VariaMos - Service alert: variamos_ms_languages is down",
    );
    expect(html).toContain("&lt;b&gt;502&lt;/b&gt;");
    expect(html).toContain("monitoring.alerts.recipients");
  });
});

describe("MailServiceImpl transport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses to send in clear text or below TLS 1.2", () => {
    const createTransport = vi.spyOn(nodemailer, "createTransport");

    new MailServiceImpl(settings);

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        requireTLS: true,
        tls: { minVersion: "TLSv1.2" },
      }),
    );
  });
});

describe("describeDuration", () => {
  it.each([
    [60 * 60 * 1000, "1 hour"],
    [2 * 60 * 60 * 1000, "2 hours"],
    [30 * 60 * 1000, "30 minutes"],
    [60 * 1000, "1 minute"],
    [0, "1 minute"],
  ])("describes %i ms as %s", (ms, text) => {
    expect(describeDuration(ms)).toBe(text);
  });
});
