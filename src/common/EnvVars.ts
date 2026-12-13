/* cspell:disable */
import { loadGitHubPrivateKey } from "#src/Infrastructure/GitHub/githubPrivateKey.js";
import { numberFromEnv } from "./numberFromEnv.js";

// The name read is the name a rejected value is reported under (ADR-0060)
const envNumber = (name: string, fallback: number) =>
  numberFromEnv(name, process.env[name], fallback);

/**
 * Environments variables declared here.
 */

export default {
  NodeEnv: process.env.NODE_ENV ?? "",
  // Read on each access: the tests switch NODE_ENV while the process runs
  get IsDevelopment(): boolean {
    return process.env.NODE_ENV === "development";
  },
  // The commit the image was built from (Dockerfile, GIT_SHA): /health and
  // /version tell which image answers (EV-148, INF-10)
  get AppVersion(): string {
    return process.env.APP_VERSION || "unknown";
  },
  // The port of the image and of nginx: without PORT, Node took a random
  // port and nothing reached the service (EV-148, INF-04)
  Port: envNumber("PORT", 4000),
  DB: {
    USER: process.env.DB_USER ?? "db_user_test",
    HOST: process.env.DB_HOST ?? "db_host_test",
    PASSWORD: process.env.DB_PASSWORD ?? "",
    DATABASE: process.env.DB_DATABASE ?? "db_database_test",
    PORT: envNumber("DB_PORT", 5432),
    SSL: process.env.DB_SSL === "true",
    SCHEMA: process.env.DB_SCHEMA ?? "variamos",
  },
  CORS: {
    // Exact origins (EV-75)
    AllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ""),
  },
  // Temporary sign-in of a local interface on production (2026-11-17): read
  // on each access, so that the end date applies without a restart
  LocalDev: {
    get Origins(): string {
      return process.env.AUTH_LOCAL_DEV_ORIGINS ?? "";
    },
    get Until(): string {
      return process.env.AUTH_LOCAL_DEV_UNTIL ?? "";
    },
  },
  CookieProps: {
    Secret: process.env.COOKIE_SECRET ?? "",
    Options: {
      httpOnly: true,
      signed: true,
      path: process.env.COOKIE_PATH ?? "",
      maxAge: envNumber("COOKIE_EXP_IN_MS", 0),
      domain: process.env.COOKIE_DOMAIN ?? "",
      secure: process.env.SECURE_COOKIE === "true",
    },
  },
  Auth: {
    GOOGLE: {
      CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI,
    },
    APP: {
      HOME_REDIRECT_URI: process.env.HOME_REDIRECT_URI,
      LOGIN_REDIRECT_URI: process.env.LOGIN_REDIRECT_URI,
      ADMIN_HOME_URI: process.env.ADMIN_HOME_URI ?? "http://localhost:3000",
      PASSWORD_RESET_EXPIRY_IN_MS: envNumber(
        "PASSWORD_RESET_EXPIRY_IN_MS",
        60 * 60 * 1000,
      ),
      BCRYPT_SALT_ROUNDS: envNumber("BCRYPT_SALT_ROUNDS", 10),
      // 32 bytes in base64; empty, two-factor enrollment is unavailable
      MFA_ENCRYPTION_KEY: process.env.MFA_ENCRYPTION_KEY ?? "",
      // 32 bytes in base64; empty, secret configurations cannot be changed
      CONFIG_ENCRYPTION_KEY: process.env.CONFIG_ENCRYPTION_KEY ?? "",
    },
  },
  DOCKER: {
    // tcp://<proxy>:2375: the socket proxy (EV-71); takes over SOCKET_PATH
    HOST: process.env.DOCKER_HOST ?? "",
    SOCKET_PATH: process.env.DOCKER_SOCKET_PATH ?? "",
  },
  BACKUP: {
    // Status of the nightly database backup, written by the server (EV-86)
    STATUS_FILE: process.env.BACKUP_STATUS_FILE ?? "",
  },
  MONITORING: {
    HEALTH_CHECK_INTERVAL_MS: envNumber("HEALTH_CHECK_INTERVAL_MS", 30000),
  },
  SMTP: {
    HOST: process.env.SMTP_HOST ?? "smtp-relay.brevo.com",
    PORT: envNumber("SMTP_PORT", 587),
    USER: process.env.SMTP_USER ?? "",
    PASSWORD: process.env.SMTP_PASSWORD ?? "",
    FROM: process.env.SMTP_FROM ?? '"VariaMos" <noreply@variamos.com>',
  },
  GITHUB: {
    MANAGED_REPOS: (process.env.GITHUB_MANAGED_REPOS ?? "")
      .split(",")
      .map((repo) => repo.trim())
      .filter((repo) => repo !== ""),
    APP_ID: process.env.GITHUB_APP_ID ?? "",
    // Read once at start: from the file of GITHUB_PRIVATE_KEY_PATH, else
    // from GITHUB_PRIVATE_KEY; "" when unusable, which checkSecrets reports
    // (EV-14)
    PRIVATE_KEY: loadGitHubPrivateKey(process.env).key,
  },
  NOTIFICATION: {
    SERVICE_URL:
      process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:3000",
    // Sends notifications (POST /notifications); it signs no user token
    INTERNAL_TOKEN: process.env.NOTIFICATION_INTERNAL_TOKEN ?? "",
    // The session private key, which variamos-security also reads: it
    // signs the access tokens of the notification service (ADR-0126)
    SESSION_PRIVATE_KEY_PATH: process.env.VARIAMOS_PRIVATE_KEY_PATH ?? "",
  },
} as const;
