import { hasPermissions } from "@variamosple/variamos-security";
import { type Response, Router } from "express";
import type { BackgroundTaskSummary } from "#src/Domain/Scheduling/Entity/BackgroundTaskStatus.js";
import type { SessionSigningCheck } from "./sessionSigningCheck.js";

export const HEALTH_ROUTE = "/health";

/** The permission of the monitoring page, which also reads the details. */
const HEALTH_DETAILS_PERMISSION = "micro-services::query";

/** Resolves when the database answers; the router bounds it to 1.5 s. */
type DatabaseCheck = () => Promise<void>;

/** The mails waiting for another attempt and those given up (ADM-N35). */
interface MailDelivery {
  pending: number;
  abandoned: number;
  lastAbandonedAt: string | null;
}

/** What GET /health checks besides the process itself. */
export interface HealthChecks {
  database: DatabaseCheck;
  sessionSigning: SessionSigningCheck;
  /** Shown, never part of the status: a mail server down is no deployment failure. */
  mail: () => MailDelivery;
  /**
   * The background tasks, in numbers only (ADM-N51): shown, never part of
   * the status, like the mails.
   */
  backgroundTasks: () => BackgroundTaskSummary;
}

type CheckStatus = "UP" | "DOWN";

interface Probe {
  database: { status: CheckStatus; latencyMs: number };
  sessionSigning: { status: CheckStatus };
}

/** The database, bounded to 1.5 s, then the signing of a session token. */
async function probe(checks: HealthChecks): Promise<Probe> {
  let dbStatus: CheckStatus = "UP";
  let dbLatencyMs = 0;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const dbStart = Date.now();
    await Promise.race([
      checks.database(),
      new Promise<void>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("DB check timeout")), 1500);
      }),
    ]);
    dbLatencyMs = Date.now() - dbStart;
  } catch {
    dbStatus = "DOWN";
  } finally {
    // A timer per call would otherwise live 1.5 s after the answer (INF-14)
    clearTimeout(timeout);
  }

  // The reason stays in the log of the start: /health is public
  const signingStatus: CheckStatus = (await checks.sessionSigning()).ok
    ? "UP"
    : "DOWN";

  return {
    database: { status: dbStatus, latencyMs: dbLatencyMs },
    sessionSigning: { status: signingStatus },
  };
}

/**
 * The service is UP only when its database answers and it can still sign
 * and verify a session token; otherwise it is DEGRADED (503), which the
 * check after a deployment refuses (ADM-N01).
 *
 * GET /health is public: it gives the shared contract (EV-108) and nothing
 * more (INF-14). The check after a deployment reads serviceName, status and
 * uptimeSeconds, the CI the version, the monitoring and Docker the status.
 * GET /health/details adds what only the people who watch the service need:
 * the latency of the database, the mails and the background tasks.
 */
export function createHealthRouter(
  checks: HealthChecks,
  version: () => string,
): Router {
  const router = Router();

  const answer = async (res: Response, detailed: boolean) => {
    const { database, sessionSigning } = await probe(checks);
    const status =
      database.status === "UP" && sessionSigning.status === "UP"
        ? "UP"
        : "DEGRADED";

    res.status(status === "UP" ? 200 : 503).json({
      status,
      serviceName: "variamos_ms_admin",
      version: version(),
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      checks: detailed
        ? {
            database,
            sessionSigning,
            mail: checks.mail(),
            backgroundTasks: checks.backgroundTasks(),
          }
        : { database: { status: database.status }, sessionSigning },
    });
  };

  router.get("/", (_req, res) => answer(res, false));
  router.get(
    "/details",
    hasPermissions([HEALTH_DETAILS_PERMISSION]),
    (_req, res) => answer(res, true),
  );

  return router;
}
